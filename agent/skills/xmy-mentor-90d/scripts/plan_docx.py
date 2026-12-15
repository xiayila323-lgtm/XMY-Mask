"""Build a local, editable Word plan from the skill's four-table Markdown format."""
import re
import sys
from io import BytesIO
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZIP_DEFLATED

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
ACTION = ["这段要做到什么", "具体怎么做", "什么时候往下走"]
HEADERS = [
    ["你手里有什么", "能用来帮谁做什么", "先问清什么"],
    ACTION, ACTION, ["总利润", "旅游业绩", "自办活动", "主理人孵化"],
]
DAYS = [[], [(1, 7), (8, 15), (16, 30)], [(31, 45), (46, 60), (61, 75), (76, 90)], []]


def cells(line):
    if not line.endswith("|") or line.endswith(r"\|"):
        raise ValueError("表格每行需用竖线结尾")
    return [s.strip().replace(r"\|", "|") for s in re.split(r"(?<!\\)\|", line[1:-1])]


def check_table(index, rows):
    headers = HEADERS[index]
    if rows[0] != headers or len(rows) < 3 or any(len(r) != len(headers) for r in rows):
        raise ValueError(f"第 {index+1} 章表头、列数或数据行有误")
    if any(not re.fullmatch(r":?-{3,}:?", cell) for cell in rows[1]):
        raise ValueError("检查表头下的 Markdown 分隔行")
    data = rows[2:]
    if any(not cell for row in data for cell in row):
        raise ValueError("表格有空白单元格，缺失目标请填「未提供」")
    if len(data) not in ((1, 2, 3), (3,), (4,), (1,))[index]:
        raise ValueError(f"第 {index+1} 章表格行数不符")
    for row, (start, end) in zip(data, DAYS[index]):
        if not re.match(fr"第\s*{start}\s*[-–—~～至到]\s*{end}\s*天", row[0]):
            raise ValueError(f"检查阶段顺序，第 {start}–{end} 天应写在首列开头")
    return [headers, *data]


def paragraph(text, style="Normal"):
    return (f'<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr>'
            f'<w:r><w:t xml:space="preserve">{escape(text)}</w:t></w:r></w:p>')


def table(rows):
    widths = [2375] * 4 if len(rows[0]) == 4 else [2520, 3720, 3260]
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
    if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", source):
        raise ValueError("正文含非法控制字符")
    lines = [s.strip() for s in source.splitlines() if s.strip()]
    if len(lines) < 5 or not re.fullmatch(r"享梦游·.+90天专属事业发展计划", lines[0]) or \
            lines[1] != "公司送给你的第一份创业赋能礼物" or not lines[2].startswith("## 写给"):
        raise ValueError("请先完成计划标题、赠语与短笺")
    xml = [paragraph(lines[0], "Title"), paragraph(lines[1], "Subtitle"), paragraph(lines[2][3:], "Heading2")]
    i, chapter, tables = 3, 0, 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("#"):
            if (chapter == 0 and i < 5) or chapter != tables or chapter >= 4 or not line.startswith(f"# 0{chapter+1} "):
                raise ValueError("需要短笺两段、按序四章、每章一张表")
            xml.append(paragraph(line[2:], "Heading1"))
            chapter += 1
        elif line.startswith("|"):
            if chapter != tables + 1:
                raise ValueError("请在对应章节内各放一张表")
            rows = []
            while i < len(lines) and lines[i].startswith("|"):
                rows.append(cells(lines[i]))
                i += 1
            xml.append(table(check_table(tables, rows)))
            tables += 1
            continue
        else:
            xml.append(paragraph(line))
        i += 1
    if tables != 4 or lines[-1].startswith("|"):
        raise ValueError("计划不完整，请检查四张表和末尾求助语")
    return "".join(xml)


def styles():
    parts = [f'<w:styles xmlns:w="{W}">']
    for name, size, color, before, after in [
        ("Normal", 22, "192F3D", 75, 90), ("Title", 36, "123843", 0, 40),
        ("Subtitle", 21, "196764", 0, 80), ("Heading1", 28, "155754", 220, 90),
        ("Heading2", 24, "155754", 150, 60), ("Column", 20, "FFFFFF", 0, 0),
        ("Cell", 20, "192F3D", 0, 0),
    ]:
        bold = '<w:b/>' if name not in ("Normal", "Cell", "Subtitle") else ""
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
