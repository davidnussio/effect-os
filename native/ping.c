// One IPv4 ICMP echo probe. Blocking socket I/O happens in this short-lived
// child, so an interrupted ping can be reaped by the process manager.
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/ip_icmp.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static double milliseconds(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

static int failed(const char *what) {
    perror(what);
    return 1;
}

int main(int argc, char **argv) {
    struct sockaddr_in target = {.sin_family = AF_INET};
    if (argc != 2 || inet_pton(AF_INET, argv[1], &target.sin_addr) != 1) {
        fprintf(stderr, "usage: ping4 <IPv4>\n");
        return 1;
    }
    int fd = socket(AF_INET, SOCK_RAW, IPPROTO_ICMP);
    if (fd < 0) return failed("socket");

    struct icmphdr echo = {.type = ICMP_ECHO};
    echo.un.echo.id = htons((unsigned short)getpid());
    echo.un.echo.sequence = htons(1);
    unsigned sum = (ICMP_ECHO << 8) + (unsigned short)getpid() + 1;
    echo.checksum = htons(~((sum & 0xffff) + (sum >> 16)));

    double start = milliseconds();
    if (sendto(fd, &echo, sizeof echo, 0, (struct sockaddr *)&target, sizeof target) < 0)
        return failed("sendto");

    struct pollfd pfd = {.fd = fd, .events = POLLIN};
    for (;;) {
        int remaining = 1000 - (int)(milliseconds() - start);
        if (remaining <= 0) break;
        int ready = poll(&pfd, 1, remaining);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) return failed("poll");
        if (!ready) break;

        unsigned char buf[128];
        struct sockaddr_in peer;
        socklen_t len = sizeof peer;
        ssize_t n = recvfrom(fd, buf, sizeof buf, 0, (struct sockaddr *)&peer, &len);
        if (n < 0) return failed("recvfrom");
        if (n < 20 || peer.sin_addr.s_addr != target.sin_addr.s_addr) continue;
        size_t offset = (buf[0] & 15) * 4;
        struct icmphdr reply;
        if (offset < 20 || offset + sizeof reply > (size_t)n) continue;
        memcpy(&reply, buf + offset, sizeof reply);
        if (reply.type != ICMP_ECHOREPLY || reply.code != 0 ||
            reply.un.echo.id != echo.un.echo.id || reply.un.echo.sequence != echo.un.echo.sequence)
            continue;
        printf("%.3f\n", milliseconds() - start);
        return 0;
    }
    puts("timeout");
    return 0;
}
