import json,subprocess,re
from pathlib import Path
def git(*a):return subprocess.check_output(['git',*a],text=True).strip()
def parse(s):
 if not re.fullmatch(r'v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)',s):raise SystemExit('版本格式错误')
 return tuple(map(int,s[1:].split('.')))
tag='v'+json.loads(Path('plugins/product-image-annotation/plugin.json').read_text())['version']
if parse(tag)<=(0,4,10):raise SystemExit('不得复用测试版本')
for old in git('tag','-l','v*').splitlines():
 if old==tag and git('rev-list','-1',tag)==git('rev-parse','HEAD') and git('status','--porcelain')=='':continue
 if parse(old)>=parse(tag):raise SystemExit('版本必须递增')
subprocess.run(['python3',str(Path(__file__).with_name('check-parity.py'))],check=True)
print(tag)
