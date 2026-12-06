#!/bin/sh
# Open Plugin Analytics: the installer client for macOS and Linux.
# Follows SPEC.md 0.1 (sections 4, 5.5 and 6.1). Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
#
# Call it from your installer's own scripts:
#
#   opa-install.sh started  --product example-synth --developer example-audio --key YOUR_PROJECT_KEY --version 1.4.0
#   opa-install.sh finished --product example-synth --developer example-audio --key YOUR_PROJECT_KEY --version 1.4.0 --formats vst3,au
#   opa-install.sh failed   --product example-synth --developer example-audio --key YOUR_PROJECT_KEY --version 1.4.0 --reason disk_full
#
# What it does:
#   - Creates the Install ID in the file the product's own client reads, so one installation is counted once.
#   - Sends one event (install_started, install_finished, install_failed or uninstalled) with kind "installer".
#   - Under opt_in, which is the default, it sends nothing unless you pass --consent granted, or the person
#     has already agreed on this machine. Pass --consent only when the person chose it in your installer.
#   - It never fails your installer: it always exits 0, sends at most once, waits 8 seconds at most and says
#     nothing unless you pass --verbose.
#
# Options:
#   --product SLUG          required: the product's slug
#   --developer SLUG        required: your folder name on disk, the same one the product's client uses
#   --key KEY               your project key at audiopluginanalytics.com, or
#   --remote URL            your own receiver (HTTPS, or plain HTTP on localhost, 127.0.0.1 or [::1])
#   --version V             the product's version
#   --consent-model M       opt_in (default) or notice
#   --consent C             granted or denied: what the person chose in your installer. It is stored.
#   --formats LIST          for finished: what was installed, such as vst3,au
#   --seconds N             for finished: how long it took. Left out, it is counted from "started".
#   --reason TOKEN          for failed: one of your own fixed labels (letters, digits, _ and -). Anything
#                           else is sent as "other", so an error message with a path in it cannot travel.
#   --channel SLUG          where this build was downloaded from
#   --share-across-products one Install ID and one choice for all your products (the client's
#                           Sharing::acrossDeveloperProducts)
#   --data-root DIR         replaces the per-user data folder. For tests.
#   --verbose               says on standard error what was done
#   --debug                 dev mode, for your own machines: it implies --verbose and prints the batch, sends
#                           the channel as "dev" whatever --channel says, and keeps its files in
#                           <developer>/opa-dev, where the product's client looks when it is in dev mode too
#
# Environment: OPA_REMOTE replaces the remote for a test. OPA_DEBUG=1 is the same as --debug.
# DO_NOT_TRACK=1 is treated as denied.
# When it runs as root (a macOS package does), it works for the person at the console, or for OPA_USER.

action=${1:-}
[ $# -gt 0 ] && shift

product= developer= key= remote= version= model=opt_in consent= formats= seconds= reason= channel= shared=0 root= verbose=0 debug=0

while [ $# -gt 0 ]; do
    case "$1" in
        --product)               product=${2:-}; shift ;;
        --developer)             developer=${2:-}; shift ;;
        --key)                   key=${2:-}; shift ;;
        --remote)                remote=${2:-}; shift ;;
        --version)               version=${2:-}; shift ;;
        --consent-model)         model=${2:-}; shift ;;
        --consent)               consent=${2:-}; shift ;;
        --formats)               formats=${2:-}; shift ;;
        --seconds)               seconds=${2:-}; shift ;;
        --reason)                reason=${2:-}; shift ;;
        --channel)               channel=${2:-}; shift ;;
        --data-root)             root=${2:-}; shift ;;
        --share-across-products) shared=1 ;;
        --verbose)               verbose=1 ;;
        --debug)                 debug=1 ;;
        *)                       ;;
    esac
    shift
done

[ "${OPA_DEBUG:-}" = 1 ] && debug=1
[ "$debug" = 1 ] && verbose=1

say() { [ "$verbose" = 1 ] && printf 'opa: %s\n' "$*" >&2; return 0; }
stop() { say "$*"; exit 0; }

# True when the whole of $1 matches the extended pattern $2.
matches() { printf '%s' "$1" | grep -Eq "^($2)\$"; }

slug='[a-z0-9][a-z0-9-]{0,63}'
install_id_pattern='[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'

case "$action" in
    started)     event=install_started ;;
    finished)    event=install_finished ;;
    failed)      event=install_failed ;;
    uninstalled) event=uninstalled ;;
    *)           stop "the first argument must be started, finished, failed or uninstalled" ;;
esac

matches "$product" "$slug"   || stop "--product must be a slug"
matches "$developer" "$slug" || stop "--developer must be a slug"

# --- the remote (SPEC.md 6.1) ----------------------------------------------------------------------------

if [ -n "${OPA_REMOTE:-}" ]; then
    remote=$OPA_REMOTE
elif [ -z "$remote" ] && [ -n "$key" ]; then
    matches "$key" '[A-Za-z0-9_-]{1,128}' || stop "--key is not a project key"
    remote="https://audiopluginanalytics.com/in/$key"
fi

# Only characters that are safe in an address and on a command line.
{ matches "$remote" 'https?://[][A-Za-z0-9._~:/?#@!$&()*+,;=%-]+' && [ ${#remote} -le 2000 ]; } || stop "no usable remote: pass --key or --remote"

authority=$(printf '%s' "$remote" | sed -E 's|^[a-zA-Z]+://||; s|[/?#].*$||')
case "$authority" in
    *@*|'') stop "the remote is not a valid address" ;;
    \[*)    remote_host=$(printf '%s' "$authority" | sed -E 's|^(\[[^]]*\]).*$|\1|') ;;
    *)      remote_host=${authority%%:*} ;;
esac
remote_host=$(printf '%s' "$remote_host" | tr 'A-Z' 'a-z')

case "$remote" in
    https://*|HTTPS://*) protocol=https ;;
    *)
        protocol=http
        case "$remote_host" in
            localhost|127.0.0.1|'[::1]') ;;
            *) stop "plain HTTP is allowed only for localhost, 127.0.0.1 and [::1]" ;;
        esac ;;
esac

# --- whose machine this is -------------------------------------------------------------------------------

os=linux
[ "$(uname -s)" = Darwin ] && os=macos

owner=
home=${HOME:-}

if [ -z "$root" ] && [ "$(id -u)" = 0 ]; then
    # A package installer runs as root. The files belong to the person, not to root.
    owner=${OPA_USER:-${SUDO_USER:-}}
    [ -z "$owner" ] && [ "$os" = macos ] && owner=$(stat -f %Su /dev/console 2>/dev/null)
    matches "$owner" '[A-Za-z0-9._-]{1,64}' || stop "running as root with no person to work for"
    [ "$owner" = root ] && stop "running as root with no person to work for"

    if [ "$os" = macos ]; then
        home=$(dscl . -read "/Users/$owner" NFSHomeDirectory 2>/dev/null | sed 's/^NFSHomeDirectory: //')
    else
        home=$(getent passwd "$owner" 2>/dev/null | cut -d: -f6)
    fi
fi

if [ -z "$root" ]; then
    [ -d "$home" ] || stop "no home folder"
    if [ "$os" = macos ]; then root="$home/Library/Application Support"; else root="$home/.config"; fi
fi

# Dev mode keeps to a folder of its own, so it never shares an Install ID or a choice with a real installation.
folder=opa
[ "$debug" = 1 ] && { folder=opa-dev; channel=dev; }

developer_dir="$root/$developer/$folder"
product_dir="$developer_dir/$product"
if [ "$shared" = 1 ]; then install_file="$developer_dir/install.txt"; else install_file="$product_dir/install.txt"; fi
installer_file="$product_dir/installer.txt"

mkdir -p "$product_dir" 2>/dev/null || stop "the data folder could not be created"

read_value() { [ -f "$1" ] && sed -n "s/^$2=//p" "$1" | head -n 1 | tr -d '\r'; }

give_to_owner() { [ -n "$owner" ] && chown -R "$owner" "$root/$developer" 2>/dev/null; return 0; }

# --- the Install ID (SPEC.md 5.4): sixteen random bytes, nothing about the machine ------------------------

make_install_id() {
    hex=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')
    [ ${#hex} -eq 32 ] || return 1
    case $(printf '%s' "$hex" | cut -c17) in
        [0-3]) variant=8 ;; [4-7]) variant=9 ;; [89ab]) variant=a ;; *) variant=b ;;
    esac
    printf '%s-%s-4%s-%s%s-%s' "$(printf '%s' "$hex" | cut -c1-8)" "$(printf '%s' "$hex" | cut -c9-12)" \
        "$(printf '%s' "$hex" | cut -c14-16)" "$variant" "$(printf '%s' "$hex" | cut -c18-20)" "$(printf '%s' "$hex" | cut -c21-32)"
}

install_id=$(read_value "$install_file" install_id)
stored=$(read_value "$install_file" consent)
case "$stored" in granted|denied) ;; *) stored=unset ;; esac
before=$stored

write_install() {
    tmp="$install_file.$$"
    printf 'install_id=%s\nconsent=%s\n' "$install_id" "$stored" > "$tmp" 2>/dev/null && mv -f "$tmp" "$install_file" 2>/dev/null
}

changed=0

if ! matches "$install_id" "$install_id_pattern"; then
    install_id=$(make_install_id) || stop "no random source"
    matches "$install_id" "$install_id_pattern" || stop "no random source"
    changed=1
fi

# What the person chose in the installer, when the installer asked.
case "$consent" in
    granted|denied) [ "$stored" != "$consent" ] && { stored=$consent; changed=1; } ;;
    '') ;;
    *) say "--consent must be granted or denied: ignored" ;;
esac

[ "$changed" = 1 ] && { write_install || stop "the Install ID could not be saved"; }
give_to_owner

[ "$debug" = 1 ] && say "dev mode. Channel dev, files in $product_dir"
say "install id $install_id, consent $stored"

# --- may anything be sent? (SPEC.md section 4) ------------------------------------------------------------

now=$(date +%s)
sent_before=$(read_value "$installer_file" sent)

if [ "${DO_NOT_TRACK:-}" = 1 ]; then
    stop "DO_NOT_TRACK is set: nothing sent"
fi

if [ "$stored" = denied ]; then
    # Promise P4. If this installer sent something before the person said no, it owes one opt_out. Then silence.
    if [ "$before" != denied ] && [ "$sent_before" = 1 ]; then
        event=opt_out
        rm -f "$installer_file"
    else
        rm -f "$installer_file"
        stop "the person said no: nothing sent"
    fi
elif [ "$stored" = unset ] && [ "$model" != notice ]; then
    stop "opt_in and no consent yet: nothing sent"
fi

# --- the event -------------------------------------------------------------------------------------------

props=

case "$event" in
    install_started)
        printf 'start=%s\nsent=1\n' "$now" > "$installer_file" 2>/dev/null ;;
    install_finished)
        matches "$formats" '[a-z0-9]+(,[a-z0-9]+){0,15}' || stop "--formats must be a list such as vst3,au"
        if ! matches "$seconds" '[0-9]{1,6}'; then
            start=$(read_value "$installer_file" start)
            seconds=
            matches "$start" '[0-9]{1,12}' && [ "$now" -ge "$start" ] && [ $((now - start)) -lt 86400 ] && seconds=$((now - start))
        fi
        props="\"formats\":\"$formats\""
        [ -n "$seconds" ] && props="$props,\"seconds\":$seconds"
        printf 'sent=1\n' > "$installer_file" 2>/dev/null ;;
    install_failed)
        matches "$reason" '[a-z0-9][a-z0-9_-]{0,63}' || reason=other
        props="\"reason\":\"$reason\""
        printf 'sent=1\n' > "$installer_file" 2>/dev/null ;;
    uninstalled)
        rm -f "$installer_file" ;;
esac

give_to_owner

context="\"product\":\"$product\",\"kind\":\"installer\""
matches "$version" '[0-9A-Za-z.+_-]{1,32}' && context="$context,\"version\":\"$version\""
context="$context,\"install_id\":\"$install_id\",\"os\":\"$os\""

if [ "$os" = macos ]; then
    os_version="macOS $(sw_vers -productVersion 2>/dev/null)"
else
    os_version=$( (. /etc/os-release 2>/dev/null && printf '%s %s' "$NAME" "$VERSION_ID") )
fi
os_version=$(printf '%s' "$os_version" | tr -cd 'A-Za-z0-9. _-' | cut -c1-64 | sed 's/ *$//')
matches "$os_version" '[A-Za-z0-9. _-]{3,64}' && context="$context,\"os_version\":\"$os_version\""
matches "$channel" "$slug" && context="$context,\"channel\":\"$channel\""

body="{\"spec\":\"0.1\",\"context\":{$context},\"events\":[{\"event\":\"$event\",\"ts\":$now"
[ -n "$props" ] && body="$body,\"props\":{$props}"
body="$body}]}"

[ "$debug" = 1 ] && say "batch $body"

# --- one POST, no retry, no redirect, no cookies (SPEC.md 5.1 and 6.1) -----------------------------------

command -v curl >/dev/null 2>&1 || stop "curl was not found: nothing sent"

status=$(printf '%s' "$body" | curl -sS -m 8 --proto "=$protocol" -o /dev/null -w '%{http_code}' \
    -X POST -A 'opa-installer/0.1' -H 'Content-Type: application/json' -H 'Accept: application/json' \
    -H 'Accept-Language: en' --data-binary @- "$remote" 2>/dev/null)

say "$event sent to $remote_host: ${status:-no answer}"
exit 0
