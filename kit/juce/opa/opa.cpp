/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.

    The only code that is not in the headers: asking the operating system whether a process is still running.
    The crash check of rule C9 needs it to tell a marker left by a dead run from one that belongs to a run
    still going in another process. Nothing here installs a handler of any kind.
*/

#ifdef OPA_H_INCLUDED
 #error "Incorrect use of the opa module cpp file: add it to your build, do not include it."
#endif

// Only Windows needs its native headers here. On Apple platforms they are Objective-C and this is a C++ file.
#if defined (_WIN32)
 #define JUCE_CORE_INCLUDE_NATIVE_HEADERS 1
#endif

#include "opa.h"

#if ! JUCE_WINDOWS
 #include <cerrno>
 #include <signal.h>
 #include <unistd.h>
#endif

namespace opa::detail
{

int currentProcessId()
{
   #if JUCE_WINDOWS
    return (int) GetCurrentProcessId();
   #else
    return (int) ::getpid();
   #endif
}

bool isProcessRunning (int pid)
{
    if (pid <= 0)
        return false;

   #if JUCE_WINDOWS
    if (auto handle = OpenProcess (PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD) pid))
    {
        DWORD code = 0;
        const auto running = GetExitCodeProcess (handle, &code) != 0 && code == STILL_ACTIVE;
        CloseHandle (handle);
        return running;
    }

    return GetLastError() == ERROR_ACCESS_DENIED;
   #else
    // Signal 0 sends nothing. It only asks whether the process exists.
    return ::kill ((pid_t) pid, 0) == 0 || errno == EPERM;
   #endif
}

} // namespace opa::detail
