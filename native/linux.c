// musl names utsname.domainname only with _GNU_SOURCE.
#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <sys/mount.h>

// Return errno before control passes back through Bun's FFI.
int effectos_mount(const char *filesystem, const char *target) {
    return mount(filesystem, target, filesystem, 0, NULL) == 0 ? 0 : errno;
}

#include <signal.h>
#include <sys/reboot.h>
#include <sys/wait.h>
#include <unistd.h>

// Positive PIDs only. Bun owns the exit status of its registered children.
int effectos_reap(int pid) {
    if (getpid() != 1 || pid <= 1) return EINVAL;
    int result;
    do {
        result = waitpid(pid, NULL, WNOHANG);
    } while (result < 0 && errno == EINTR);
    return result < 0 && errno != ECHILD ? errno : 0;
}

// Probe for remaining children without consuming a Bun-managed status.
int effectos_children_pending(void) {
    siginfo_t info;
    int result;
    do {
        result = waitid(P_ALL, 0, &info, WEXITED | WNOHANG | WNOWAIT);
    } while (result < 0 && errno == EINTR);
    if (result == 0) return 1;
    return errno == ECHILD ? 0 : -errno;
}

int effectos_stop_children(int force) {
    if (getpid() != 1) return EPERM;
    if (kill(-1, force ? SIGKILL : SIGTERM) == 0 || errno == ESRCH) return 0;
    return errno;
}

int effectos_poweroff(void) {
    if (getpid() != 1) return EPERM;
    sync();
    return reboot(RB_POWER_OFF) == -1 ? errno : 0;
}

#include <string.h>
#include <sys/utsname.h>

#define EFFECTOS_UTS_FIELD 65

// Copies sysname, nodename, release, version, machine and domainname into
// six NUL-terminated slots of EFFECTOS_UTS_FIELD bytes each.
int effectos_uname(char *buffer) {
    struct utsname name;
    if (uname(&name) != 0) return errno;
    const char *fields[] = {name.sysname, name.nodename, name.release, name.version, name.machine, name.domainname};
    for (int i = 0; i < 6; i++) {
        char *slot = buffer + i * EFFECTOS_UTS_FIELD;
        strncpy(slot, fields[i], EFFECTOS_UTS_FIELD - 1);
        slot[EFFECTOS_UTS_FIELD - 1] = '\0';
    }
    return 0;
}
