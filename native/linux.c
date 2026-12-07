#include <errno.h>
#include <stddef.h>
#include <sys/mount.h>

// Return errno before control passes back through Bun's FFI.
int effectos_mount(const char *filesystem, const char *target) {
    return mount(filesystem, target, filesystem, 0, NULL) == 0 ? 0 : errno;
}
