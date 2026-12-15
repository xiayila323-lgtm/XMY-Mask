"""Run with python3 -B tests/mentor_docx_test.py."""
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree
from zipfile import ZipFile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent/skills/xmy-mentor-90d/scripts"))
from plan_docx import W, build

SAMPLE = r"""享梦游·你的90天专属事业发展计划
公司送给你的第一份创业赋能礼物
## 写给你
你能教家长拍运动照。
先问他们想拍什么。
# 01 你的事业诊断与发展方向
|你手里有什么|能用来帮谁做什么|先问清什么|
|---|---|---|
|手机 & 支架|教家长拍照|场地 <室外> \| 室内|
启动预算 0 元。
# 02 第1—30天：成为会经营的享梦游人
|这段要做到什么|具体怎么做|什么时候往下走|
|---|---|---|
|第1–7天 学习|练习拍照|讲清区别|
|第8–15天 访谈|问家长|确认难点|
|第16–30天 记录|写一页|收集问题|
# 03 第31—90天：验证业务，积累成果
|这段要做到什么|具体怎么做|什么时候往下走|
|---|---|---|
|第31–45天 方案|给家长看|约好时间|
|第46–60天 试办|当面教|独立完成|
|第61–75天 回访|询问效果|有反馈|
|第76–90天 记录|整理收支|确认意愿|
# 04 你的目标与事业支持
|总利润|旅游业绩|自办活动|主理人孵化|
|---|---|---|---|
|未提供|未提供|1 场|0 人|
想办一次摄影练习，在哪里能看到活动流程？
"""


class PlanTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        self.md = Path("计划.md")
        self.md.write_text(SAMPLE, encoding="utf-8-sig")

    def test_native_tables_and_latest_goals(self):
        with ZipFile(build(self.md.name)) as document:
            self.assertIsNone(document.testzip())
            for part in document.namelist():
                ElementTree.fromstring(document.read(part))
            root = ElementTree.fromstring(document.read("word/document.xml"))
        tables = root.findall(f".//{{{W}}}tbl")
        self.assertEqual([len(t.findall(f"{{{W}}}tr")) for t in tables], [2, 4, 5, 2])
        self.assertEqual(len(root.findall(f".//{{{W}}}tblHeader")), 4)
        self.assertIn("场地 <室外> | 室内", list(tables[0].itertext()))
        self.assertEqual(list(tables[-1].itertext())[-4:], ["未提供", "未提供", "1 场", "0 人"])

    def test_no_partial_file(self):
        for bad in ("# 03", "第8–15天", "0 人", "先问清什么", "启动预算", "想办一次摄影练习，在哪里能看到活动流程？"):
            with self.subTest(bad=bad):
                self.md.write_text(SAMPLE.replace(bad, "\0" if bad == "启动预算" else ""), encoding="utf-8")
                with self.assertRaises(ValueError):
                    build(self.md.name)
                self.assertFalse(self.md.with_suffix(".docx").exists())

    def test_preserves_previous_version(self):
        doc = self.md.with_suffix(".docx")
        doc.write_bytes(b"original")
        with self.assertRaises(FileExistsError):
            build(self.md.name)
        self.assertEqual(doc.read_bytes(), b"original")

    def test_workspace_only(self):
        with self.assertRaises(ValueError):
            build(str(self.md.resolve()))
        with self.assertRaises(ValueError):
            build(str(Path("..") / self.md.name))


if __name__ == "__main__":
    unittest.main()
