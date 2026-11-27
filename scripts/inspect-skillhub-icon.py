"""只读核实 SkillHub ZIP 和现有安装内容，不执行安装。"""
import hashlib
import io
import json
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

slug = "multi-search-engine"
version = "3.0.4"
url = f"https://api.skillhub.cn/api/v1/download?slug={slug}&version={version}"
with urlopen(url, timeout=30) as response:
    package = response.read()
output = Path("tmp/skillhub-icon-investigation")
output.mkdir(parents=True, exist_ok=True)
(output / f"{slug}-{version}.zip").write_bytes(package)
installed = Path.home() / ".guada-dev/skills" / slug
with ZipFile(io.BytesIO(package)) as archive:
    files = [info.filename for info in archive.infolist() if not info.is_dir()]
    comparisons = []
    for name in files:
        target = installed / name
        expected = hashlib.sha256(archive.read(name)).hexdigest()
        actual = hashlib.sha256(target.read_bytes()).hexdigest() if target.is_file() else None
        comparisons.append({"file": name, "identical": actual == expected})
    report = {"slug": slug, "version": version, "files": files, "installed_comparison": comparisons}
    (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
