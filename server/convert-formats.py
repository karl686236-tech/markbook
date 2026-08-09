#!/usr/bin/env python3
"""MarkBook 多格式转换器（Pandoc 引擎 + PDF 备用）。
使用全球最成熟的文档转换工具 Pandoc 处理 docx/epub/html/rtf/odt，
PDF 交由 pdfplumber 提取。"""
import sys, os, subprocess

PANDOC = os.path.expanduser("~/.local/bin/pandoc")
if not os.path.exists(PANDOC):
    PANDOC = "pandoc"  # fallback to system PATH

# Pandoc 输入格式映射
PANDOC_FORMATS = {
    ".docx": "docx", ".doc": "docx",
    ".epub": "epub",
    ".html": "html", ".htm": "html",
    ".rtf": "rtf",
    ".odt": "odt",
    ".md": "markdown", ".txt": "markdown",
}

def pandoc_convert(path, fmt):
    """用 Pandoc 转换为 GitHub Flavored Markdown。"""
    result = subprocess.run(
        [PANDOC, "-f", fmt, "-t", "gfm", "--wrap=none", "--markdown-headings=atx", path],
        capture_output=True, text=True, timeout=120
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or "Pandoc conversion failed")
    return result.stdout

def pdf_convert(path):
    """用 pdfplumber 提取 PDF 文本。"""
    import pdfplumber
    with pdfplumber.open(path) as pdf:
        pages = [p.extract_text() for p in pdf.pages if p.extract_text()]
    return "\n\n".join(pages)

if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(1)
    path = sys.argv[1]
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext == ".pdf":
            result = pdf_convert(path)
        elif ext in PANDOC_FORMATS:
            result = pandoc_convert(path, PANDOC_FORMATS[ext])
        else:
            sys.exit(1)
        sys.stdout.write(result)
    except Exception as e:
        sys.stderr.write("CONVERT_ERROR: " + str(e) + "\n")
        sys.exit(1)
