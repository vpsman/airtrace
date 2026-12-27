"""Bundle the static dashboard as a single offline HTML file."""
from pathlib import Path
import re

root = Path(__file__).resolve().parents[1]
web = root / "web"
html = (web / "index.html").read_text(encoding="utf-8")
css = (web / "app.css").read_text(encoding="utf-8")
html = html.replace('<link rel="stylesheet" href="./app.css" />', f"<style>{css}</style>")

# Inline scripts execute immediately. Move them after the dashboard markup
# so they see the same DOM and execution order as the deferred scripts.
scripts = []
pattern = r'    <script defer src="\./([\w-]+\.js)"></script>\n'
for name in re.findall(pattern, html):
    code = (web / name).read_text(encoding="utf-8")
    scripts.append(f"<script>\n{code}\n</script>")
html = re.sub(pattern, "", html)
if "data-standalone" not in html or not scripts or "<script src=" in html:
    raise ValueError("Expected the standalone dashboard and its scripts")
html = html.replace("</body>", "\n".join(scripts) + "\n</body>")
output = root / "dist" / "airtrace-demo.html"
output.parent.mkdir(exist_ok=True)
output.write_text(html, encoding="utf-8")
print(output)
