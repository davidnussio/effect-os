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

int effectos_reboot(void) {
    if (getpid() != 1) return EPERM;
    sync();
    return reboot(RB_AUTOBOOT) == -1 ? errno : 0;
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

#include <arpa/inet.h>
#include <fcntl.h>
#include <net/if.h>
#include <net/route.h>
#include <netinet/in.h>
#include <stdio.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>

// Loads an uncompressed kernel module. A module that is already loaded is not an error.
int effectos_load_module(const char *path) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return errno;
    int error = syscall(SYS_finit_module, fd, "", 0) == 0 ? 0 : errno;
    close(fd);
    return error == EEXIST ? 0 : error;
}

static int interface_request(const char *name, struct ifreq *request, int *sock) {
    if (strlen(name) >= IFNAMSIZ) return ENAMETOOLONG;
    memset(request, 0, sizeof *request);
    strncpy(request->ifr_name, name, IFNAMSIZ - 1);
    *sock = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    return *sock < 0 ? errno : 0;
}

static int finish(int sock, int result) {
    int error = result < 0 ? errno : 0;
    close(sock);
    return error;
}

int effectos_link_set(const char *name, int up) {
    struct ifreq request;
    int sock;
    int error = interface_request(name, &request, &sock);
    if (error) return error;
    if (ioctl(sock, SIOCGIFFLAGS, &request) < 0) return finish(sock, -1);
    if (up) request.ifr_flags |= IFF_UP;
    else request.ifr_flags &= ~IFF_UP;
    return finish(sock, ioctl(sock, SIOCSIFFLAGS, &request));
}

static void set_ipv4(struct sockaddr *target, in_addr_t address) {
    struct sockaddr_in *ipv4 = (struct sockaddr_in *)target;
    memset(ipv4, 0, sizeof *ipv4);
    ipv4->sin_family = AF_INET;
    ipv4->sin_addr.s_addr = address;
}

static in_addr_t prefix_mask(int prefix) {
    return htonl(prefix == 0 ? 0 : 0xffffffffu << (32 - prefix));
}

int effectos_ipv4_set(const char *name, const char *address, int prefix) {
    struct in_addr parsed;
    if (prefix < 0 || prefix > 32 || inet_pton(AF_INET, address, &parsed) != 1) return EINVAL;
    struct ifreq request;
    int sock;
    int error = interface_request(name, &request, &sock);
    if (error) return error;
    set_ipv4(&request.ifr_addr, parsed.s_addr);
    if (ioctl(sock, SIOCSIFADDR, &request) < 0) return finish(sock, -1);
    set_ipv4(&request.ifr_netmask, prefix_mask(prefix));
    return finish(sock, ioctl(sock, SIOCSIFNETMASK, &request));
}

// Writes "a.b.c.d/prefix" into out (at least 19 bytes), or "" without an address.
int effectos_ipv4_get(const char *name, char *out) {
    out[0] = '\0';
    struct ifreq request;
    int sock;
    int error = interface_request(name, &request, &sock);
    if (error) return error;
    if (ioctl(sock, SIOCGIFADDR, &request) < 0) {
        error = errno;
        close(sock);
        return error == EADDRNOTAVAIL ? 0 : error;
    }
    struct in_addr address = ((struct sockaddr_in *)&request.ifr_addr)->sin_addr;
    if (ioctl(sock, SIOCGIFNETMASK, &request) < 0) return finish(sock, -1);
    close(sock);
    int prefix = __builtin_popcount(ntohl(((struct sockaddr_in *)&request.ifr_netmask)->sin_addr.s_addr));
    char text[INET_ADDRSTRLEN];
    inet_ntop(AF_INET, &address, text, sizeof text);
    snprintf(out, 19, "%s/%d", text, prefix);
    return 0;
}

int effectos_route_default(const char *gateway) {
    struct in_addr parsed;
    if (inet_pton(AF_INET, gateway, &parsed) != 1) return EINVAL;
    struct rtentry route;
    memset(&route, 0, sizeof route);
    set_ipv4(&route.rt_dst, INADDR_ANY);
    set_ipv4(&route.rt_genmask, INADDR_ANY);
    set_ipv4(&route.rt_gateway, parsed.s_addr);
    route.rt_flags = RTF_UP | RTF_GATEWAY;
    int sock = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (sock < 0) return errno;
    int error = ioctl(sock, SIOCADDRT, &route) < 0 ? errno : 0;
    close(sock);
    return error == EEXIST ? 0 : error;
}
