import struct
import zlib

from stickerhub.utils.image_size import detect_image_size


def _png(width: int, height: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    chunk = struct.pack(">I", len(ihdr)) + b"IHDR" + ihdr
    return b"\x89PNG\r\n\x1a\n" + chunk + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr))


def test_png_size() -> None:
    assert detect_image_size(_png(512, 384)) == (512, 384)


def test_gif_size() -> None:
    content = b"GIF89a" + struct.pack("<HH", 320, 240) + b"\x00" * 8
    assert detect_image_size(content) == (320, 240)


def test_webp_vp8x_size() -> None:
    payload = b"VP8X" + struct.pack("<I", 10) + b"\x00" * 4
    payload += (511).to_bytes(3, "little") + (255).to_bytes(3, "little")
    content = b"RIFF" + struct.pack("<I", len(payload) + 4) + b"WEBP" + payload
    assert detect_image_size(content) == (512, 256)


def test_webp_vp8l_size() -> None:
    bits = (100 - 1) | ((50 - 1) << 14)
    payload = b"VP8L" + struct.pack("<I", 5) + b"\x2f" + bits.to_bytes(4, "little")
    content = b"RIFF" + struct.pack("<I", len(payload) + 4) + b"WEBP" + payload
    assert detect_image_size(content) == (100, 50)


def test_jpeg_size() -> None:
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00" + b"\x00" * 9
    sof0 = b"\xff\xc0" + struct.pack(">HBHH", 11, 8, 200, 300) + b"\x01\x01\x11\x00"
    content = b"\xff\xd8" + app0 + sof0 + b"\xff\xd9"
    assert detect_image_size(content) == (300, 200)


def test_unknown_returns_none() -> None:
    assert detect_image_size(b"not an image at all") is None
    assert detect_image_size(b"") is None
