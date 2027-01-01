#include <jansson.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#define WEBP_LIMIT (4 * 1024 * 1024)
#define SIDE_LIMIT 2048

#ifdef DECODE
#include <string.h>
#include <webp/decode.h>
#include <webp/demux.h>

static int convert(int width, int height, size_t size) {
    uint8_t *file = malloc(WEBP_LIMIT);
    if (!file) return 1;
    size_t length = fread(file, 1, WEBP_LIMIT, stdin);
    if (length < 20 || getc(stdin) != EOF || ferror(stdin)) return 1;
    // libwebp also accepts raw VP8 and ignores bytes past the RIFF container.
    uint32_t riff_size = file[4] | (uint32_t)file[5] << 8 |
        (uint32_t)file[6] << 16 | (uint32_t)file[7] << 24;
    if (riff_size != length - 8 || memcmp(file, "RIFF", 4) || memcmp(file + 8, "WEBP", 4)) return 1;
    WebPBitstreamFeatures features;
    if (WebPGetFeatures(file, length, &features) != VP8_STATUS_OK ||
        features.has_animation || features.width != width || features.height != height) return 1;
    WebPData data = { file, length };
    WebPDemuxer *demux = WebPDemux(&data);
    if (!demux || (WebPDemuxGetI(demux, WEBP_FF_FORMAT_FLAGS) & ANIMATION_FLAG) ||
        WebPDemuxGetI(demux, WEBP_FF_FRAME_COUNT) != 1 ||
        WebPDemuxGetI(demux, WEBP_FF_CANVAS_WIDTH) != (uint32_t)width ||
        WebPDemuxGetI(demux, WEBP_FF_CANVAS_HEIGHT) != (uint32_t)height) return 1;
    WebPDemuxDelete(demux);
    uint8_t *rgba = malloc(size);
    if (!rgba || !WebPDecodeRGBAInto(file, length, rgba, size, width * 4)) return 1;
    return fwrite(rgba, 1, size, stdout) != size;
}
#else
#include <webp/encode.h>

static int convert(int width, int height, size_t size) {
    uint8_t *rgba = malloc(size);
    if (!rgba || fread(rgba, 1, size, stdin) != size ||
        getc(stdin) != EOF || ferror(stdin)) return 1;
    uint8_t *file = NULL;
    size_t length = WebPEncodeRGBA(rgba, width, height, width * 4, 85.0f, &file);
    if (!length || length > WEBP_LIMIT) return 1;
    return fwrite(file, 1, length, stdout) != length;
}
#endif

int main(void) {
    uint8_t prefix[4];
    char header[1024];
    if (fread(prefix, 1, 4, stdin) != 4) return 1;
    uint32_t length = (uint32_t)prefix[0] << 24 | prefix[1] << 16 |
        prefix[2] << 8 | prefix[3];
    if (!length || length > sizeof header || fread(header, 1, length, stdin) != length) return 1;
    json_t *input = json_loadb(header, length, JSON_REJECT_DUPLICATES, NULL);
    json_int_t width, height;
    if (!input || json_unpack(input, "{s:I,s:I!}", "width", &width, "height", &height) ||
        width < 1 || width > SIDE_LIMIT || height < 1 || height > SIDE_LIMIT) return 1;
    return convert(width, height, width * height * 4) || fflush(stdout) == EOF;
}
