"""Render a local coaching note with editable paragraphs, headings and tables."""
import re
import sys
from io import BytesIO
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZIP_DEFLATED

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
WIDTHS = {2: (3500, 6000), 3: (2520, 3720, 3260), 4: (2375,) * 4}


def cells(line):
    if not line.endswith("|") or line.endswith(r"\|"):
        raise ValueError("表格每行需用竖线结尾")
    return [s.strip().replace(r"\|", "|") for s in re.split(r"(?<!\\)\|", line[1:-1])]


def check_table(rows):
    columns = len(rows[0])
    if columns not in WIDTHS or len(rows) < 3 or any(len(r) != columns for r in rows):
        raise ValueError("请检查表头、分隔行和数据行，每行须有相同的 2 至 4 列")
    if any(not re.fullmatch(r":?-{3,}:?", cell) for cell in rows[1]):
        raise ValueError("检查表头下的 Markdown 分隔行")
    if any(not cell for row in rows for cell in row):
        raise ValueError("表格有空白单元格，信息缺失时请填「未提供」")
    return [rows[0], *rows[2:]]


def paragraph(text, style="Normal"):
    return (f'<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr>'
            f'<w:r><w:t xml:space="preserve">{escape(text)}</w:t></w:r></w:p>')


def table(rows):
    widths = WIDTHS[len(rows[0])]
    borders = "".join(f'<w:{side} w:val="single" w:sz="5" w:color="CBD7DB"/>'
                      for side in ("top", "left", "bottom", "right", "insideH", "insideV"))
    padding = "".join(f'<w:{side} w:w="95" w:type="dxa"/>' for side in ("top", "left", "bottom", "right"))
    grid = "".join(f'<w:gridCol w:w="{width}"/>' for width in widths)
    xml = [f'<w:tbl><w:tblPr><w:tblW w:w="9500" w:type="dxa"/><w:tblBorders>{borders}</w:tblBorders>'
           f'<w:tblLayout w:type="fixed"/><w:tblCellMar>{padding}</w:tblCellMar></w:tblPr><w:tblGrid>{grid}</w:tblGrid>']
    for i, row in enumerate(rows):
        fill = "165A59" if not i else ("EFF6F5" if i % 2 == 0 else "FFFFFF")
        xml.append('<w:tr><w:trPr><w:cantSplit/>' + ('<w:tblHeader/>' if not i else '') + '</w:trPr>')
        for cell, width in zip(row, widths):
            xml.append(f'<w:tc><w:tcPr><w:tcW w:w="{width}" w:type="dxa"/><w:shd w:fill="{fill}"/>'
                       '</w:tcPr>' + paragraph(cell, "Cell" if i else "Column") + '</w:tc>')
        xml.append('</w:tr>')
    return "".join(xml) + "</w:tbl>"


def body(source):
    if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]", source):
        raise ValueError("正文含无效字符")
    lines = [s.strip() for s in source.strip().splitlines()]
    if len(lines) < 2 or lines[0].startswith(("#", "|")):
        raise ValueError("首行写纯文本标题，另起一行写正文")
    xml = [paragraph(lines[0], "Title")]
    pending_heading = 0
    i = 1
    while i < len(lines):
        line = lines[i]
        i += 1
        if not line:
            continue
        if line.startswith("#"):
            heading = re.fullmatch(r"(#{1,2})\s+(.+)", line)
            if not heading or len(heading[1]) <= pending_heading:
                raise ValueError("请检查 # 或 ## 小标题，以及上一节是否缺少正文")
            pending_heading = len(heading[1])
            xml.append(paragraph(heading[2], f"Heading{pending_heading}"))
            continue
        pending_heading = 0
        if line.startswith("|"):
            rows = [cells(line)]
            while i < len(lines) and lines[i].startswith("|"):
                rows.append(cells(lines[i]))
                i += 1
            xml.append(table(check_table(rows)))
        else:
            if line.endswith("|") and not line.endswith(r"\|"):
                raise ValueError("表格每行需用竖线开头")
            xml.append(paragraph(line))
    if pending_heading:
        raise ValueError("最后一个小标题下缺少正文")
    return "".join(xml)


def styles():
    parts = [f'<w:styles xmlns:w="{W}">']
    for name, size, color, before, after in [
        ("Normal", 22, "192F3D", 75, 90), ("Title", 36, "123843", 0, 40),
        ("Heading1", 28, "155754", 220, 90),
        ("Heading2", 24, "155754", 150, 60), ("Column", 20, "FFFFFF", 0, 0),
        ("Cell", 20, "192F3D", 0, 0),
    ]:
        bold = '<w:b/>' if name not in ("Normal", "Cell") else ""
        keep = '<w:keepNext/>' if name not in ("Normal", "Cell") else ""
        outline = f'<w:outlineLvl w:val="{int(name[-1])-1}"/>' if name.startswith("Heading") else ""
        parts.append(f'<w:style w:type="paragraph" w:styleId="{name}"><w:name w:val="{name}"/>'
                     f'<w:pPr>{keep}<w:widowControl/><w:spacing w:before="{before}" w:after="{after}" '
                     f'w:line="242" w:lineRule="auto"/>{outline}</w:pPr><w:rPr>'
                     '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="Microsoft YaHei"/>'
                     f'{bold}<w:color w:val="{color}"/><w:sz w:val="{size}"/></w:rPr></w:style>')
    return "".join(parts) + "</w:styles>"


def relationship(kind, target):
    return ('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rId1" Type="{REL}{kind}" Target="{target}"/></Relationships>')


def render(source):
    content = body(source)
    data = BytesIO()
    with ZipFile(data, "w", ZIP_DEFLATED) as package:
        package.writestr("[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>')
        package.writestr("_rels/.rels", relationship("officeDocument", "word/document.xml"))
        package.writestr("word/_rels/document.xml.rels", relationship("styles", "styles.xml"))
        package.writestr("word/styles.xml", styles())
        package.writestr("word/document.xml", f'<w:document xmlns:w="{W}"><w:body>{content}'
            '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1150" w:right="1203" '
            'w:bottom="1150" w:left="1203" w:header="540" w:footer="540" w:gutter="0"/></w:sectPr></w:body></w:document>')
    return data.getvalue()


def build(name):
    source = Path(name)
    if (name != source.name or source.suffix.lower() != ".md" or not source.is_file()
            or source.is_symlink() or source.stat().st_nlink != 1):
        raise ValueError("请在当前工作区使用单独的 Markdown 文件名")
    result = render(source.read_text(encoding="utf-8-sig"))
    target = source.with_suffix(".docx")
    with target.open("xb") as output:
        output.write(result)
    return target


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("用法：python3 plan_docx.py 本轮计划.md")
    try:
        print(build(sys.argv[1]))
    except FileExistsError:
        sys.exit("同名文档已存在，请为本轮计划另取文件名")
    except (ValueError, OSError) as error:
        sys.exit(str(error))
