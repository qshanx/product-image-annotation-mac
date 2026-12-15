import json, subprocess, tempfile, os, hashlib
from pathlib import Path
d=Path('plugins/product-image-annotation')
v=json.loads((d/'plugin.json').read_text())['version']
with tempfile.TemporaryDirectory() as home:
 with subprocess.Popen([d/'bin/node',d/'backend.mjs'],env=dict(os.environ,PRODUCT_IMAGE_DATA=home,CODEX_HOME=home),stdin=-1,stdout=-1,text=True) as p:
  def rpc(method,**params):
   print(json.dumps(dict(jsonrpc='2.0',id=1,method=method,params=params)),file=p.stdin,flush=True)
   return json.loads(p.stdout.readline())['result']
  assert rpc('initialize',protocolVersion='2025-06-18')['serverInfo']['version']==v
  html=rpc('resources/read',uri='ui://product-image-annotation/canvas.html')['contents'][0]['text']
  assert html==(d/'画布预览.html').read_text().replace('<script src="./annotation.js" defer></script>','<script>'+(d/'annotation.js').read_text()+'</script>')
  assert (d/'annotation.js').read_text() in html
  print(v,hashlib.sha256(html.encode()).hexdigest())
