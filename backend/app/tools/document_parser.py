from __future__ import annotations

import math
import os
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from zipfile import BadZipFile

from docx import Document
from docx.oxml.ns import qn
from pypdf import PdfReader
from pypdf.errors import PdfReadError

from app.core.config import settings
from app.core.exceptions import AppError
from app.tools.ocr import marked_ocr_text, recognize_image

# Failures that belong to the *input* rather than to our code, captured only around the
# library call that opens the file. Deliberately narrow: a ValueError or KeyError raised
# later by our own reading/OCR code is a defect in this program and must keep
# propagating, and PDF rasterization runs in a dedicated single-threaded subprocess to
# isolate native library state and honor process-level boundaries. Password protection
# is detected explicitly via ``is_encrypted``, not by exception type.
_PDF_OPEN_ERRORS = (PdfReadError, FileNotFoundError)
_DOCX_OPEN_ERRORS = (BadZipFile, KeyError, ValueError)
_PDF_RENDER_SCALE = 2.0
_PIXEL_LIMIT_EXIT_CODE = 42

_PDFIUM_RENDER_SCRIPT = """
import math
import sys
import pypdfium2 as pdfium

path, page_index_raw, scale_raw, max_pixels_raw = sys.argv[1:5]
page_index = int(page_index_raw)
scale = float(scale_raw)
max_pixels = int(max_pixels_raw)

doc = None
page = None
bitmap = None
image = None
try:
    doc = pdfium.PdfDocument(path)
    page = doc[page_index]
    width, height = page.get_size()
    pixel_width = math.ceil(width * scale)
    pixel_height = math.ceil(height * scale)
    if pixel_width <= 0 or pixel_height <= 0 or pixel_width * pixel_height > max_pixels:
        sys.exit(42)
    bitmap = page.render(scale=scale)
    if bitmap.width <= 0 or bitmap.height <= 0 or bitmap.width * bitmap.height > max_pixels:
        sys.exit(42)
    image = bitmap.to_pil()
    image.save(sys.stdout.buffer, format="PNG")
finally:
    for resource in (image, bitmap, page, doc):
        if resource is not None:
            closer = getattr(resource, "close", None)
            if callable(closer):
                closer()
"""


@dataclass(frozen=True, slots=True)
class DocumentSection:
    section_type: str
    content: str
    page_number: int | None


class _PdfDocument:
    """Explicitly closed PDF reader wrapper without finaliser reliance."""

    def __init__(self, path: Path) -> None:
        self._stream = Path(path).open("rb")  # noqa: SIM115
        try:
            self._reader = PdfReader(self._stream, strict=False)
        except BaseException:
            self._stream.close()
            raise

    @property
    def is_encrypted(self) -> bool:
        return bool(self._reader.is_encrypted)

    def __enter__(self) -> _PdfDocument:
        return self

    def __exit__(self, *_args) -> bool:
        self.close()
        return False

    def close(self) -> None:
        stream = getattr(self, "_stream", None)
        if stream is not None and not stream.closed:
            stream.close()

    def __iter__(self):
        yield from self._reader.pages


def _open_pdf_document(path: Path) -> _PdfDocument:
    return _PdfDocument(path)


def _expected_render_size(page, scale: float) -> tuple[int, int]:
    box = getattr(page, "cropbox", None) or page.mediabox
    width = float(box.width)
    height = float(box.height)
    rotation = int(getattr(page, "rotation", 0) or 0) % 360
    if rotation in {90, 270}:
        width, height = height, width
    return math.ceil(width * scale), math.ceil(height * scale)


def _render_pdf_page_png(
    path: Path, page_index: int, *, scale: float, max_image_pixels: int
) -> bytes:
    """Render one PDF page to PNG bytes in a dedicated single-threaded subprocess."""
    timeout = min(30.0, float(settings.task_timeout_seconds))
    try:
        completed = subprocess.run(
            [
                sys.executable,
                "-c",
                _PDFIUM_RENDER_SCRIPT,
                str(path),
                str(page_index),
                str(scale),
                str(max_image_pixels),
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            timeout=timeout,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except subprocess.TimeoutExpired as error:
        raise AppError("处理超时，已终止解析进程；请精简文件后重试", code=4026) from error

    if completed.returncode == _PIXEL_LIMIT_EXIT_CODE:
        raise AppError("PDF页面像素过大，无法安全进行OCR识别", code=4026)
    if completed.returncode != 0 or not completed.stdout.startswith(b"\x89PNG\r\n\x1a\n"):
        raise AppError("PDF页面渲染失败，请重新导出后上传", code=4025)
    return completed.stdout


def _docx_text(root) -> str:
    """Read visible OOXML text, including textboxes and nested tables, once."""
    chunks: list[str] = []
    mc = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"

    def visit(node):
        if node.tag in {qn("w:del"), qn("w:moveFrom")}:
            return
        if node.tag == mc + "AlternateContent":
            # DrawingML and VML can hold two copies of the same textbox.
            branches = list(node)
            branch = next((n for n in branches if n.tag == mc + "Choice"), None)
            if branch is None:
                branch = next((n for n in branches if n.tag == mc + "Fallback"), None)
            if branch is not None:
                visit(branch)
            return
        if node.tag == qn("w:t"):
            chunks.append(node.text or "")
            return
        if node.tag in {qn("w:br"), qn("w:cr")}:
            chunks.append("\n")
        elif node.tag == qn("w:tab"):
            chunks.append("\t")
        for child in node:
            visit(child)
        if node.tag in {qn("w:p"), qn("w:tr")}:
            chunks.append("\n")

    visit(root)
    return "\n".join(line.strip() for line in "".join(chunks).splitlines() if line.strip())


def parse_document(path: Path, mime_type: str) -> list[DocumentSection]:
    if mime_type == "application/pdf" or path.suffix.lower() == ".pdf":
        # Only opening the file is classified as an input problem. Everything inside the
        # document (page reads, OCR) runs outside this capture so an internal ValueError
        # is never reported to the user as a corrupt upload.
        try:
            document = _open_pdf_document(Path(path))
        except _PDF_OPEN_ERRORS as error:
            raise AppError(
                "PDF文件无法解析，可能已损坏，请重新导出后上传", code=4024
            ) from error
        with document:
            if document.is_encrypted:
                raise AppError("PDF文件已加密，需要密码才能打开，请移除密码后重新上传", code=4024)
            sections = []
            ocr_pages = 0
            for index, page in enumerate(document):
                text = (page.extract_text() or "").strip()
                if text:
                    sections.append(DocumentSection("page", text, index + 1))
                elif settings.ocr_enabled and ocr_pages < settings.ocr_max_pages:
                    pixel_width, pixel_height = _expected_render_size(page, _PDF_RENDER_SCALE)
                    if (
                        pixel_width <= 0
                        or pixel_height <= 0
                        or pixel_width * pixel_height > settings.ocr_max_image_pixels
                    ):
                        raise AppError("PDF页面像素过大，无法安全进行OCR识别", code=4026)
                    png_bytes = _render_pdf_page_png(
                        Path(path),
                        index,
                        scale=_PDF_RENDER_SCALE,
                        max_image_pixels=settings.ocr_max_image_pixels,
                    )
                    result = recognize_image(png_bytes)
                    ocr_pages += 1
                    if result.text:
                        sections.append(
                            DocumentSection("ocr_page", marked_ocr_text(result), index + 1)
                        )
            if not sections:
                raise AppError(
                    "PDF未提取或识别到可分析文字，请上传清晰扫描件或文字版文档", code=4024
                )
            return sections
    if (
        mime_type == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        or path.suffix.lower() == ".docx"
    ):
        # Same split as the PDF branch: only the package open is an input problem, while
        # _docx_text (our own traversal) keeps its exceptions.
        try:
            document = Document(path)
            body = document.element.body
        except _DOCX_OPEN_ERRORS as error:
            raise AppError("文档无法解析，可能已损坏，请重新导出后上传", code=4024) from error
        text = _docx_text(body)
        if not text:
            raise AppError("文档没有可分析文字，请检查内容或先进行OCR识别", code=4024)
        return [DocumentSection("document", text, None)]
    if mime_type.startswith("text/") or path.suffix.lower() in {".txt", ".md"}:
        text = path.read_text(encoding="utf-8-sig").strip()
        if not text:
            raise AppError("文档没有可分析文字，请检查内容", code=4024)
        return [DocumentSection("document", text, None)]
    if mime_type.startswith("image/") or path.suffix.lower() in {
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".bmp",
    }:
        result = recognize_image(path.read_bytes())
        if not result.text:
            raise AppError("图片未识别到可分析文字，请上传清晰原图", code=4024)
        return [DocumentSection("ocr_image", marked_ocr_text(result), 1)]
    raise AppError("仅支持PDF、DOCX、TXT或常见图片文件", code=4020, status_code=415)


def language_for(path: Path) -> str | None:
    return {
        ".py": "Python",
        ".java": "Java",
        ".go": "Go",
        ".js": "JavaScript",
        ".jsx": "JavaScript React",
        ".ts": "TypeScript",
        ".tsx": "TypeScript React",
        ".vue": "Vue",
        ".sql": "SQL",
        ".sh": "Shell",
    }.get(path.suffix.lower())
