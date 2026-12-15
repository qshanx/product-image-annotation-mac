(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const embedded = window.parent !== window;
  const maxBytes = 8 * 1024 * 1024;
  const maxPixels = 16_000_000;
  const maxReferencePixels = 40_000_000;
  const maxNotes = 8;
  const tools = [...document.querySelectorAll('[data-tool]')];
  const canvas = $('canvas');
  const viewport = $('viewport');
  const context = canvas.getContext('2d');
  const undoStack = [];
  const redoStack = [];
  const touches = new Map();
  const drawingSizes = { arrow: 40, brush: 24, erase: 16 };
  const narrow = matchMedia('(max-width: 820px)');
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const statuses = {
    prepared: ['已保存', '发送状态待确认。可以先看聊天是否已收到这单。'],
    submitted: ['已发给 Codex', '等候 Codex 读取这单的原图和批注。'],
    processing: ['Codex 正在处理', 'Codex 已读取素材，生成过程可在当前对话里查看。'],
    complete: ['终稿已就绪', '可对比修改前后、下载，或在成图上继续标注。'],
    failed: ['本次未完成', '可恢复原批注，调整后再发。'],
  };
  const hints = {
    rectangle: '拖出选框，松手后直接输入要求。',
    brush: '连续涂选，写一次要求。可用「擦除」修边。',
    erase: '只擦当前涂选，原图和其他选区不变。',
    moveBrush: '拖动选区或用方向键微调，按住 Shift 每次移动 10 像素。',
    arrow: '点一下目标，或把箭尖拖向要改的位置。',
    pan: '按住拖动画布，松开即停。',
  };
  let photo;
  let reference;
  let annotations = [];
  let selected = null;
  let drawingTool = 'rectangle';
  let gesture;
  let pan;
  let pinch;
  let touchTransform = false;
  let adjustment;
  let holdingSpace = false;
  let noteEditing = false;
  let resizingNote;
  let zoom = 1;
  let nextFrame;
  let view = 'empty';
  let busy = false;
  let connected = false;
  let canDownload = false;
  let change = 0;
  let draftId;
  let record;
  let recordImages = {};
  let reopenedRun = false;
  let transmitting = false;
  let pollTimer;
  let loadingStatus = false;
  let hostId;

  function notice(text = '', error = false) {
    $('notice').textContent = text;
    $('notice').hidden = !text;
    $('notice').toggleAttribute('data-error', error);
  }

  function controls() {
    const start = $('primary');
    const instruction = $('taskText').value.trim();
    const missing = instruction ? -1 : annotations.findIndex(item => !item.text.trim());
    const needsText = !instruction && !annotations.length;
    const whole = !annotations.length || annotations.some(wholeImage);
    start.hidden = !embedded || !$('reconnect').hidden || view === 'empty' || (view === 'run' && record?.status !== 'complete');
    start.textContent = view === 'run' ? '下载终稿' : busy ? '正在发送…' : whole ? '整图发送' : '发送给 Codex';
    if (view === 'editor' && !busy) {
      if (!connected) start.textContent = '连接中…';
      else if (missing !== -1 && missing !== selected) start.textContent = '填写第 ' + (missing + 1) + ' 处';
      else if (needsText) start.textContent = '写修改要求';
    }
    start.disabled = busy || (view === 'editor' && (!connected || Boolean(gesture || adjustment || touchTransform)));
    start.title = view === 'editor' && missing !== -1 ? '先填写第 ' + (missing + 1) + ' 处修改要求' : '';
    for (const [index, entry] of Array.from($('notes').children).entries()) {
      entry.firstElementChild.toggleAttribute('data-missing', !instruction && !annotations[index]?.text.trim());
    }
    $('undo').disabled = busy || !undoStack.length;
    $('redo').disabled = busy || !redoStack.length;
    $('whole').disabled = busy || !!annotations.length;
    $('historyButton').disabled = busy || transmitting || !connected;
    for (const name of ['newImage', 'editAgain', 'editResult']) $(name).disabled = busy || transmitting;
    $('showResult').disabled = $('showComparison').disabled = !recordImages.result;
    for (const name of ['moreButton', 'replace', 'taskText', 'noteText', 'addReference', 'removeReference', 'removeNote', 'reverse', 'size', 'angle', 'resetAngle']) $(name).disabled = busy;
    for (const button of tools) button.disabled = busy || (button.dataset.tool === 'erase' && annotations[selected]?.tool !== 'brush');
    $('moveBrush').disabled = $('doneNote').disabled = busy;
  }

  function show(next) {
    view = next;
    $('saveStatus').hidden = true;
    $('discardDraft').hidden = !embedded || view !== 'editor';
    for (const name of ['empty', 'editor', 'run']) $(name).hidden = name !== view;
    const image = view === 'run' ? record : photo;
    $('fileName').hidden = view === 'empty' || !image;
    $('fileName').textContent = image ? image.name + ' · ' + image.width + ' × ' + image.height : '';
    $('fileName').title = $('fileName').textContent;
    $('fileName').parentElement.title = $('fileName').textContent;
    if (view !== 'run') clearTimeout(pollTimer);
    controls();
  }

  function readImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('图片读取失败，请重新选择。'));
      reader.readAsDataURL(file);
    });
  }

  async function localPhoto(file, limit = maxPixels) {
    if (!file || !file.size || file.size > maxBytes ||
      !(/^image\/(png|jpeg|webp)$/.test(file.type) || (!file.type && /\.(png|jpe?g|webp)$/i.test(file.name)))) {
      throw new Error('请选择 8 MB 以内的 PNG、JPG 或 WebP 图片。');
    }
    const url = await readImage(file);
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw new Error('这张图片无法读取，请换一个文件。');
    }
    if (image.naturalWidth * image.naturalHeight > limit) {
      throw new Error('请选择不超过 ' + limit / 10_000 + ' 万像素的图片。');
    }
    return { url, name: file.name || '粘贴的图片', width: image.naturalWidth, height: image.naturalHeight };
  }

  let revision = '';
  let storedPhoto, storedReference, saveTimer;
  let saving = Promise.resolve();
  let editNumber = 0;

  function saveLabel(text, error = false) {
    const label = $('saveStatus');
    label.hidden = !text || view !== 'editor';
    label.textContent = text;
    label.toggleAttribute('data-error', error);
    label.title = error ? '点击重试' : '';
  }

  function changed(delay = 0) {
    draftId = undefined;
    if (!embedded || view !== 'editor') return;
    ++editNumber;
    saveLabel('保存中…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushDraft, delay);
  }

  function flushDraft() {
    if (!saveTimer || !connected || view !== 'editor') return saving;
    if (gesture || adjustment) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flushDraft, 150);
      return saving;
    }
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const number = editNumber;
    const image = photo, extra = reference;
    const metadata = file => {
      if (!file) return;
      const { url, ...info } = file;
      return { ...info, mime: url.slice(5, url.indexOf(';')) };
    };
    const state = JSON.stringify({ photo: metadata(image), reference: metadata(extra), annotations, drawingSizes,
      instruction: $('taskText').value, selected, drawingTool, zoom, left: viewport.scrollLeft, top: viewport.scrollTop });
    saving = saving.then(async () => {
      if (number !== editNumber) return;
      const args = { action: 'save', revision, state };
      if (storedPhoto !== image) args.source = encoded(image.url);
      if (extra && storedReference !== extra) args.reference = encoded(extra.url);
      const result = await callTool('product_image_draft', args, 45000);
      revision = result.structuredContent.revision;
      storedPhoto = image;
      storedReference = extra;
      if (number === editNumber) {
        if ($('saveStatus').hasAttribute('data-error')) notice();
        saveLabel('已存草稿');
      }
    }).catch(error => {
      if (number === editNumber) {
        saveLabel('未保存 · 重试', true);
        notice(error.message, true);
      }
    });
    return saving;
  }

  async function clearDraft() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    await saving;
    if (revision) await callTool('product_image_draft', { action: 'clear', revision });
    revision = '';
    storedPhoto = storedReference = undefined;
    saveLabel('');
  }

  async function restoreDraft() {
    const generation = change;
    const saved = (await callTool('product_image_draft', { action: 'read' }, 45000)).structuredContent;
    if (generation !== change) return false;
    revision = saved?.revision ?? '';
    if (!saved?.state) return false;
    const { photo: image, annotations: notes, reference: extra, instruction, selected: index, drawingTool: tool, zoom: magnification, left, top } = saved.state;
    const restore = (meta, bytes) => {
      if (!meta) return;
      if (!['image/jpeg','image/png','image/webp'].includes(meta.mime) || !bytes) throw new Error('草稿图片无法读取。');
      return { ...meta, url: 'data:' + meta.mime + ';base64,' + bytes };
    };
    for (const key of Object.keys(drawingSizes)) {
      const size = saved.state.drawingSizes?.[key];
      if (Number.isFinite(size)) drawingSizes[key] = clamp(size, 6, 120);
    }
    storedPhoto = restore(image, saved.source);
    storedReference = restore(extra, saved.reference);
    editPhoto(storedPhoto, notes, storedReference, instruction);
    if (notes[index]) openNote(index, false, false);
    if (tools.some(button => button.dataset.tool === tool) || tool === 'moveBrush') selectTool(tool);
    zoom = clamp(magnification || 1, 1, 12);
    sizeImage();
    viewport.scrollTo(left || 0, top || 0);
    saveLabel('已恢复草稿');
    return true;
  }

  $('saveStatus').onclick = () => { if (!busy && $('saveStatus').hasAttribute('data-error')) changed(); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) void flushDraft(); });
  window.addEventListener('pagehide', flushDraft);
  $('discardDraft').onclick = () => {
    moreMenu.hidePopover();
    const dialog = $('discardDialog');
    dialog.returnValue = 'cancel';
    dialog.showModal();
  };
  $('discardDialog').onclose = async () => {
    if ($('discardDialog').returnValue !== 'discard') return;
    busy = true;
    controls();
    try {
      await clearDraft();
      ++change;
      photo = reference = undefined;
      annotations = [];
      selected = null;
      $('photo').removeAttribute('src');
      show('empty');
      notice();
    } catch (error) { notice(error.message, true); }
    finally { busy = false; controls(); }
  };
  $('restoreDraft').onclick = async () => {
    $('history').close();
    try { if (!await restoreDraft()) notice('当前对话已没有草稿。'); }
    catch (error) { notice(error.message, true); }
  };

  function allowReplace() {
    if (view === 'editor' ? (!reference && !annotations.length && !$('taskText').value.trim()) : !revision) return Promise.resolve(true);
    const dialog = $('replaceDialog');
    if (dialog.open) return Promise.resolve(false);
    dialog.returnValue = 'cancel';
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'replace'), { once: true }));
  }

  async function choose(files) {
    if (busy || transmitting || !files.length) return;
    if (files.length !== 1) return notice('请一次拖入一张商品图。', true);
    const generation = ++change;
    try {
      const next = await localPhoto(files[0]);
      if (generation !== change || !(await allowReplace()) || generation !== change) return;
      editPhoto(next);
      changed();
    } catch (error) {
      if (generation === change) notice(error.message, true);
    }
  }

  function fileInput(id, select) {
    const field = $(id);
    field.addEventListener('change', () => {
      const files = [...field.files];
      field.value = '';
      void select(files);
    });
    return () => field.click();
  }

  const chooseFile = fileInput('upload', choose);
  $('drop').onclick = $('newImage').onclick = chooseFile;
  const moreMenu = $('moreMenu');
  $('replace').onclick = () => { moreMenu.hidePopover(); chooseFile(); };
  moreMenu.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    const button = $('moreButton').getBoundingClientRect();
    moreMenu.style.top = button.bottom + 5 + 'px';
    moreMenu.style.right = Math.max(10, innerWidth - button.right) + 'px';
    moreMenu.style.left = 'auto';
    moreMenu.style.bottom = 'auto';
  });
  $('addReference').onclick = fileInput('referenceUpload', async ([file]) => {
    if (view !== 'editor' || busy) return;
    const generation = change;
    try {
      const extra = await localPhoto(file, maxReferencePixels);
      if (generation !== change || view !== 'editor' || busy) return;
      reference = extra;
      changed();
      renderReference();
      notice();
    } catch (error) {
      if (generation === change) notice(error.message, true);
    }
  });
  $('removeReference').onclick = () => {
    reference = undefined;
    changed();
    renderReference();
  };

  function renderReference() {
    $('referenceCard').hidden = !reference;
    $('addReference').hidden = Boolean(reference);
    if (reference) {
      $('referenceThumb').src = reference.url;
      $('referenceName').textContent = reference.name;
      $('referenceName').title = reference.name;
    } else $('referenceThumb').removeAttribute('src');
  }

  const filesDragged = event => event.dataTransfer?.types.includes('Files');
  window.addEventListener('dragover', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
    document.body.toggleAttribute('data-drag', !busy);
  });
  window.addEventListener('dragleave', event => {
    if (!event.relatedTarget) document.body.removeAttribute('data-drag');
  });
  window.addEventListener('drop', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    document.body.removeAttribute('data-drag');
    void choose([...event.dataTransfer.files]);
  });
  window.addEventListener('paste', event => {
    if (event.target.closest?.('textarea,input,dialog')) return;
    const files = [...(event.clipboardData?.files ?? [])].filter(file => !file.type || file.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    void choose(files);
  });

  function editPhoto(next, items = [], extra, instruction = '') {
    ++change;
    photo = next;
    reference = extra;
    annotations = items.length === 1 && wholeImage(items[0]) && !items[0].text.trim() && instruction ? [] : structuredClone(items);
    $('taskText').value = instruction;
    selected = null;
    gesture = undefined;
    pan = undefined;
    adjustment = undefined;
    pinch = undefined;
    touchTransform = false;
    touches.clear();
    noteEditing = false;
    draftId = undefined;
    undoStack.length = redoStack.length = 0;
    $('photo').src = photo.url;
    zoom = 1;
    selectTool('rectangle');
    show('editor');
    sizeImage();
    viewport.scrollTo(0, 0);
    renderReference();
    renderNotes();
    window.scrollTo(0, 0);
    notice();
  }

  function atViewport(event) {
    const image = $('sheet').getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    const x = event?.clientX ?? box.left + viewport.clientWidth / 2;
    const y = event?.clientY ?? box.top + viewport.clientHeight / 2;
    return { x, y, u: image.width ? clamp((x - image.left) / image.width, 0, 1) : .5,
      v: image.height ? clamp((y - image.top) / image.height, 0, 1) : .5 };
  }

  function sizeImage(pointer, afterPointer = pointer) {
    if (view !== 'editor' || !photo || !viewport.clientWidth) return;
    const before = atViewport(pointer);
    const fit = Math.min(1, viewport.clientWidth / photo.width, viewport.clientHeight / photo.height);
    const width = Math.max(1, Math.floor(photo.width * fit * zoom));
    $('sheet').style.width = width + 'px';
    $('sheet').style.aspectRatio = photo.width + ' / ' + photo.height;
    const after = $('sheet').getBoundingClientRect();
    viewport.scrollLeft += after.left + before.u * after.width - (afterPointer?.clientX ?? before.x);
    viewport.scrollTop += after.top + before.v * after.height - (afterPointer?.clientY ?? before.y);
    const resolution = Math.min(1, (devicePixelRatio || 1) * width / photo.width, 1800 / Math.max(photo.width, photo.height));
    const rasterWidth = Math.max(1, Math.round(photo.width * resolution));
    const rasterHeight = Math.max(1, Math.round(photo.height * resolution));
    if (canvas.width !== rasterWidth || canvas.height !== rasterHeight) {
      canvas.width = rasterWidth;
      canvas.height = rasterHeight;
    }
    $('zoom').value = Math.round(zoom * 100) + '%';
    $('zoomOut').disabled = zoom <= 1;
    $('zoomIn').disabled = zoom >= 12;
    if (annotations[selected]) placeHandles(annotations[selected]);
    positionMarkers();
    syncSize();
    drawOverlay();
    placeNotePanel();
  }

  function scale(factor, event) {
    if (gesture || adjustment || touchTransform || pan) return;
    zoom = clamp(zoom * factor, 1, 12);
    sizeImage(event);
    changed(180);
  }

  $('zoomIn').onclick = () => scale(1.35);
  $('zoomOut').onclick = () => scale(1 / 1.35);
  $('fit').onclick = () => scale(1 / zoom);
  viewport.addEventListener('wheel', event => {
    if (!(event.ctrlKey || event.metaKey)) {
      if (zoom > 1 || gesture || adjustment) event.preventDefault();
      return;
    }
    event.preventDefault();
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    scale(Math.exp(-clamp(delta, -100, 100) / 280), event);
  }, { passive: false });
  new ResizeObserver(() => sizeImage()).observe(viewport);

  // Keep the two opposite corners in the original coordinate format. Rotate in
  // image pixels, since normalized x and y have different scales on a non-square photo.
  function turn(x, y, degrees) {
    const radians = degrees * Math.PI / 180;
    const c = Math.cos(radians), s = Math.sin(radians);
    return [x * c - y * s, x * s + y * c];
  }

  function frameOf({ points, angle = 0 }) {
    const [[x, y], [u, v]] = points;
    const [w, h] = turn((u - x) * photo.width / 2, (v - y) * photo.height / 2, -angle);
    return { cx: (u + x) * photo.width / 2, cy: (v + y) * photo.height / 2, w: Math.abs(w), h: Math.abs(h), angle };
  }

  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const grips = [...corners, null, [0, -1], [1, 0], [0, 1], [-1, 0]];
  function cornerOf({ cx, cy, w, h, angle }, [a, b]) {
    const [dx, dy] = turn(a * w, b * h, angle);
    return [(cx + dx) / photo.width, (cy + dy) / photo.height];
  }

  function setFrame(item, frame) {
    const { w, h, angle } = frame;
    const [x, y] = turn(w, 0, angle);
    const [u, v] = turn(0, h, angle);
    const rx = Math.abs(x) + Math.abs(u), ry = Math.abs(y) + Math.abs(v);
    if (rx > photo.width / 2 + 1e-6 || ry > photo.height / 2 + 1e-6) return false;
    frame.cx = clamp(frame.cx, rx, photo.width - rx);
    frame.cy = clamp(frame.cy, ry, photo.height - ry);
    item.points = [corners[0], corners[2]].map(sign => cornerOf(frame, sign).map(n => clamp(n, 0, 1)));
    item.angle = angle;
    return true;
  }

  function rectanglePath(target, item) {
    const frame = frameOf(item);
    target.beginPath();
    corners.forEach((sign, i) => {
      const [u, v] = cornerOf(frame, sign);
      target[i ? 'lineTo' : 'moveTo'](u * target.canvas.width, v * target.canvas.height);
    });
    target.closePath();
  }

  // Composite each selection separately. A cutout must never erase a neighbouring annotation.
  const brushLayer = document.createElement('canvas');
  function drawRegion(target, region, live) {
    if (region.tool !== 'brush') return drawShape(target, region);
    const { width, height } = target.canvas;
    if (brushLayer.width !== width) brushLayer.width = width;
    if (brushLayer.height !== height) brushLayer.height = height;
    const layer = brushLayer.getContext('2d');
    layer.clearRect(0, 0, width, height);
    layer.strokeStyle = layer.fillStyle = target === context ? '#08c994' : '#fff';
    const stroke = line => {
      layer.globalCompositeOperation = line.erase ? 'destination-out' : 'source-over';
      drawShape(layer, line);
    };
    stroke(region);
    region.strokes?.forEach(stroke);
    if (live) stroke(live);
    if (target !== context && region.strokes?.some(line => line.erase)) {
      const pixels = layer.getImageData(0, 0, width, height).data;
      if (!new Uint32Array(pixels.buffer).some(pixel => pixel !== 0)) throw new Error('第 ' + (annotations.indexOf(region) + 1) + ' 处已擦空，请补涂或删除这一处。');
    }
    target.save();
    if (target === context) target.globalAlpha = region === annotations[selected] || region === gesture ? .43 : .28;
    target.drawImage(brushLayer, 0, 0);
    target.restore();
  }

  function drawShape(target, region) {
    if (region.tool === 'rectangle') {
      rectanglePath(target, region);
      target.fill();
      return;
    }
    const { width, height } = target.canvas;
    const points = region.points.map(([x, y]) => [x * width, y * height]);
    const [first, end] = points;
    const size = region.diameter * width;
    const center = region.tool === 'arrow' ? end : first;
    if (region.tool !== 'arrow' && end) {
      target.beginPath();
      target.moveTo(...first);
      for (const point of points.slice(1)) target.lineTo(...point);
      target.lineCap = target.lineJoin = 'round';
      target.lineWidth = size;
      target.stroke();
    }
    target.beginPath();
    target.arc(...center, size / 2, 0, 2 * Math.PI);
    target.fill();
  }

  function drawArrow(region) {
    if (region.tool !== 'arrow') return;
    const [[x, y], [tipX, tipY]] = region.points.map(([u, v]) => [u * canvas.width, v * canvas.height]);
    const length = Math.hypot(tipX - x, tipY - y);
    if (!length) return;
    const stroke = Math.max(2, 2 * canvas.width / $('sheet').clientWidth);
    const head = Math.min(length / 2, stroke * 6);
    const angle = Math.atan2(tipY - y, tipX - x);
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(tipX, tipY);
    for (const side of [-.48, .48]) {
      context.moveTo(tipX, tipY);
      context.lineTo(tipX - head * Math.cos(angle + side), tipY - head * Math.sin(angle + side));
    }
    context.strokeStyle = '#fff';
    context.lineWidth = stroke * 2;
    context.lineCap = context.lineJoin = 'round';
    context.stroke();
    context.strokeStyle = '#135dcc';
    context.lineWidth = stroke;
    context.stroke();
  }

  function drawOverlay() {
    context.clearRect(0, 0, canvas.width, canvas.height);
    const items = gesture && gesture.appendTo == null ? [...annotations, gesture] : annotations;
    items.forEach((item, index) => {
      context.strokeStyle = context.fillStyle = index === selected || item === gesture ? '#08c9946e' : '#0ebd9148';
      if (wholeImage(item)) {
        context.strokeStyle = '#079c72';
        context.lineWidth = 4;
        context.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
      } else {
        drawRegion(context, item, gesture?.appendTo === index ? gesture : undefined);
        if (index === selected && item.tool === 'rectangle') {
          context.strokeStyle = '#08775b';
          context.lineWidth = Math.max(1, 1.5 * canvas.width / $('sheet').clientWidth);
          context.stroke();
        }
      }
    });
    items.forEach(drawArrow);
  }

  function redrawSoon() {
    if (nextFrame) return;
    nextFrame = requestAnimationFrame(() => {
      nextFrame = undefined;
      drawOverlay();
    });
  }

  function imagePoint(event) {
    const box = canvas.getBoundingClientRect();
    const unit = n => Math.round(clamp(n, 0, 1) * 1e6) / 1e6;
    return [unit((event.clientX - box.left) / box.width), unit((event.clientY - box.top) / box.height)];
  }

  function anchor(item) {
    const [first, last] = item.points;
    if (item.tool === 'rectangle' && !item.angle) return [Math.min(first[0], last[0]), Math.min(first[1], last[1])];
    return first;
  }

  function setPan() {
    viewport.toggleAttribute('data-pan', holdingSpace || drawingTool === 'pan');
  }

  function selectTool(tool) {
    if ((tool === 'erase' || tool === 'moveBrush') && annotations[selected]?.tool !== 'brush') tool = 'brush';
    drawingTool = tool;
    viewport.toggleAttribute('data-erase', tool === 'erase');
    viewport.toggleAttribute('data-brush', tool === 'brush');
    $('moveBrush').textContent = tool === 'moveBrush' ? '继续涂选' : '移动选区';
    $('moveBrush').setAttribute('aria-pressed', String(tool === 'moveBrush'));
    for (const button of tools) button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
    $('brushTip').hidden = true;
    canvas.removeAttribute('data-move');
    $('sizeField').hidden = !Object.hasOwn(drawingSizes, tool);
    setPan();
    syncSize();
  }
  for (const button of tools) button.onclick = event => {
    selectTool(button.dataset.tool);
    if (event.detail) viewport.focus({ preventScroll: true });
  };

  function syncSize() {
    const item = annotations[selected];
    const relevant = item && (item.tool === drawingTool || (item.tool === 'point' && drawingTool === 'arrow'));
    let hint = hints[drawingTool];
    if (drawingTool === 'pan' && zoom === 1) hint = '先点 ＋ 放大，再按住拖动画布。';
    if (relevant && drawingTool === 'rectangle' && !wholeImage(item)) hint = '拖框内移动 · 拉边缩放 · 圆钮旋转';
    $('hint').textContent = hint;
    $('sizeLabel').textContent = drawingTool === 'brush' ? '笔刷大小' : drawingTool === 'erase' ? '橡皮大小' : relevant ? '选中范围' : '范围';
    if ($('sizeField').hidden) return;
    $('size').value = relevant && drawingTool === 'arrow' ? clamp(Math.round(item.diameter * $('sheet').clientWidth), 6, 120) : drawingSizes[drawingTool];
  }

  $('size').oninput = () => {
    const item = annotations[selected];
    drawingSizes[drawingTool] = Number($('size').value);
    if (drawingTool !== 'arrow') return;
    if (!item || (item.tool !== drawingTool && !(item.tool === 'point' && drawingTool === 'arrow'))) return;
    if (resizingNote !== item) {
      remember();
      resizingNote = item;
    }
    item.diameter = Math.min(1, Number($('size').value) / $('sheet').clientWidth);
    changed();
    paintMarkers();
    positionMarkers();
    drawOverlay();
  };
  $('size').onchange = () => { resizingNote = undefined; changed(100); };

  function remember(snapshot = annotations) {
    undoStack.push(structuredClone(snapshot));
    if (undoStack.length > 40) undoStack.shift();
    redoStack.length = 0;
    changed();
    controls();
  }

  function undoOrRedo(from, to) {
    if (busy || gesture || adjustment || touchTransform || !from.length || view !== 'editor') return;
    const previousLength = annotations.length;
    to.push(structuredClone(annotations));
    annotations = from.pop();
    if (annotations.length !== previousLength || !annotations[selected]) selected = null;
    noteEditing = false;
    changed();
    renderNotes();
  }
  $('undo').onclick = () => undoOrRedo(undoStack, redoStack);
  $('redo').onclick = () => undoOrRedo(redoStack, undoStack);

  function wholeImage(item) {
    if (item.tool !== 'rectangle' || item.angle) return false;
    const [[x, y], [u, v]] = item.points;
    return Math.min(x, u) === 0 && Math.max(x, u) === 1 && Math.min(y, v) === 0 && Math.max(y, v) === 1;
  }

  function addNote(item, focus = true) {
    if (annotations.length >= maxNotes) return notice('每单最多 8 处批注。', true);
    if (annotations.some(wholeImage) || (wholeImage(item) && annotations.length)) return notice('整图和局部请分开提交。', true);
    remember();
    annotations.push({ ...item, text: '' });
    notice();
    openNote(annotations.length - 1, false, focus);
  }

  $('whole').onclick = event => {
    moreMenu.hidePopover();
    addNote({ tool: 'rectangle', points: [[0, 0], [1, 1]] }, event.pointerType !== 'touch');
  };

  function placeMarker(marker, item, occupied) {
    let [u, v] = anchor(item);
    let offset = u < .08 ? 25 : -25;
    if (item.tool === 'point') {
      const [x] = item.points[0];
      const direction = x < .74 ? 1 : -1;
      u = x + direction * item.diameter / 2;
      offset = direction * 15;
    }
    const width = $('sheet').clientWidth, height = $('sheet').clientHeight;
    const x0 = u * width + offset, y0 = v * height;
    const fits = (x, y) => !occupied.some(([a, b]) => Math.hypot(x - a, y - b) < 23);
    // Place colliding numbers near the same anchor without covering a resize handle.
    let x, y;
    search: for (const dx of [0, -25, 25]) {
      for (const dy of [0, -25, 25, -50, 50, -75, 75, -100, 100]) {
        x = clamp(x0 + dx, 11, width - 11);
        y = clamp(y0 + dy, 11, height - 11);
        if (fits(x, y)) break search;
      }
    }
    occupied.push([x, y]);
    marker.style.left = x + 'px';
    marker.style.top = y + 'px';
  }

  function positionMarkers() {
    const occupied = [...$('targetHandles').children].filter(h => !h.hidden).map(h => [h.offsetLeft, h.offsetTop]);
    for (const [i, marker] of [...$('markers').children].entries()) {
      if (annotations[i]) placeMarker(marker, annotations[i], occupied);
    }
  }

  function paintMarkers() {
    const markers = $('markers');
    markers.replaceChildren();
    annotations.forEach((item, index) => {
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'marker';
      marker.textContent = String(index + 1);
      marker.setAttribute('aria-label', '批注 ' + (index + 1));
      marker.setAttribute('aria-pressed', String(selected === index));
      marker.onclick = event => openNote(index, false, event.pointerType !== 'touch');
      markers.append(marker);
    });
  }

  const handleNames = {
    rectangle: ['调整左上角', '调整右上角', '调整右下角', '调整左下角', '拖动旋转，按住 Shift 每次转 15°', '调整上边', '调整右边', '调整下边', '调整左边'],
    arrow: ['移动箭尾', '移动箭尖'],
    point: ['移动选区中心'],
    brush: ['移动涂选范围'],
  };

  function placeHandles(item) {
    const frame = item.tool === 'rectangle' ? frameOf(item) : null;
    if (frame) {
      $('angle').value = frame.angle;
      $('degrees').value = frame.angle + '°';
    }
    for (const handle of $('targetHandles').children) {
      const index = Number(handle.dataset.point);
      let x, y;
      if (!frame) [x, y] = item.points[index];
      else if (index === 4) {
        const width = $('sheet').clientWidth;
        const offset = { ...frame, h: frame.h + 29 * photo.width / width };
        [x, y] = cornerOf(offset, [0, -1]);
        const flip = Math.min(x, 1 - x, y * photo.height / photo.width, (1 - y) * photo.height / photo.width) * width < 12;
        if (flip) [x, y] = cornerOf(offset, [0, 1]);
        handle.hidden = x < 0 || x > 1 || y < 0 || y > 1;
        handle.style.setProperty('--turn', (frame.angle + (flip ? 180 : 0)) + 'deg');
      } else {
        [x, y] = cornerOf(frame, grips[index]);
        const edge = index > 4;
        if (edge) {
          handle.hidden = 2 * (index % 2 ? frame.w : frame.h) * $('sheet').clientWidth / photo.width < 54;
          handle.style.setProperty('--edge', (frame.angle + (index % 2 ? 0 : 90)) + 'deg');
        }
        handle.style.cursor = ['nwse', 'ns', 'nesw', 'ew'][(Math.round(frame.angle / 45) + index * 2 + (edge ? 3 : 4)) % 4] + '-resize';
      }
      handle.style.left = 'clamp(4px,' + x * 100 + '%,calc(100% - 4px))';
      handle.style.top = 'clamp(4px,' + y * 100 + '%,calc(100% - 4px))';
    }
  }

  function refreshSelection(item) {
    placeHandles(item);
    positionMarkers();
    placeNotePanel();
    redrawSoon();
  }

  function translateBrush(item, original, dx, dy) {
    let left = 1, right = 0, top = 1, bottom = 0;
    for (const line of [original, ...(original.strokes || [])]) {
      for (const [x, y] of line.points) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    const x = clamp(dx, -left, 1 - right), y = clamp(dy, -top, 1 - bottom);
    const shift = points => points.map(([u, v]) => [clamp(u + x, 0, 1), clamp(v + y, 0, 1)]);
    item.points = shift(original.points);
    if (original.strokes) item.strokes = original.strokes.map(line => ({ ...line, points: shift(line.points) }));
  }

  function moveHandle(item, original, index, dx, dy) {
    const at = [clamp(original[index][0] + dx, 0, 1), clamp(original[index][1] + dy, 0, 1)];
    const other = original[1 - index];
    if (item.tool === 'arrow' && Math.hypot((at[0] - other[0]) * photo.width, (at[1] - other[1]) * photo.height) < 2) return item.points;
    return original.map((point, i) => i === index ? at : point);
  }

  function resizeFrame(frame, index, dx, dy) {
    const [a, b] = grips[index];
    const [u, v] = turn(dx, dy, -frame.angle);
    const w = Math.max(.5, frame.w + a * u / 2);
    const h = Math.max(.5, frame.h + b * v / 2);
    const [x, y] = turn(a * (w - frame.w), b * (h - frame.h), frame.angle);
    const next = { ...frame, cx: frame.cx + x, cy: frame.cy + y, w, h };
    // Stop at the first image edge without pulling the fixed corner along.
    let fraction = 1;
    for (const sign of corners) {
      const start = cornerOf(frame, sign);
      cornerOf(next, sign).forEach((value, axis) => {
        if (value < -1e-9 || value > 1 + 1e-9) {
          const bound = value < 0 ? 0 : 1;
          fraction = Math.min(fraction, (bound - start[axis]) / (value - start[axis]));
        }
      });
    }
    for (const key of ['cx', 'cy', 'w', 'h']) next[key] = frame[key] + Math.max(0, fraction) * (next[key] - frame[key]);
    return next;
  }

  function rotateTo(degrees) {
    const item = annotations[selected];
    if (!item || item.tool !== 'rectangle' || adjustment || busy || degrees === (item.angle || 0)) return;
    const frame = frameOf(item);
    const snapshot = resizingNote === item ? null : structuredClone(annotations);
    if (setFrame(item, { ...frame, angle: degrees })) {
      if (snapshot) remember(snapshot);
      else changed(100);
      resizingNote = item;
    } else notice('旋转后会超出图片，请先缩小选框。');
    refreshSelection(item);
  }
  $('angle').oninput = () => rotateTo(Number($('angle').value));
  $('angle').onchange = () => { resizingNote = undefined; };
  $('resetAngle').onclick = () => { rotateTo(0); resizingNote = undefined; };

  function hitRectangle(event) {
    if (drawingTool !== 'rectangle' || event.altKey) return -1;
    const [u, v] = imagePoint(event);
    const hits = item => {
      if (item.tool !== 'rectangle' || wholeImage(item)) return false;
      const { cx, cy, w, h, angle } = frameOf(item);
      const [x, y] = turn(u * photo.width - cx, v * photo.height - cy, -angle);
      return Math.abs(x) <= w && Math.abs(y) <= h;
    };
    return selected !== null && hits(annotations[selected]) ? selected : annotations.findLastIndex(hits);
  }

  function beginHandle(event, item, index) {
    if (busy || event.button !== 0 || touchTransform || adjustment || gesture || pan) return;
    event.preventDefault();
    viewport.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    adjustment = { id: event.pointerId, x: event.clientX, y: event.clientY, item, index,
      snapshot: structuredClone(annotations), frame: item.tool === 'rectangle' ? frameOf(item) : null };
    controls();
  }

  function dragHandle(event) {
    if (adjustment?.id !== event.pointerId) return;
    const { x, y, item, index, frame, snapshot } = adjustment;
    if (!adjustment.moved && event.clientX === x && event.clientY === y) return;
    adjustment.moved = true;
    const box = canvas.getBoundingClientRect();
    const dx = (event.clientX - x) / box.width, dy = (event.clientY - y) / box.height;
    if (item.tool === 'brush') {
      translateBrush(item, snapshot[selected], dx, dy);
    } else if (!frame) {
      item.points = moveHandle(item, snapshot[selected].points, index, dx, dy);
    } else if (index === -1) {
      setFrame(item, { ...frame, cx: frame.cx + dx * photo.width, cy: frame.cy + dy * photo.height });
    } else if (index === 4) {
      const bearing = (px, py) => Math.atan2(py - box.top - frame.cy * box.height / photo.height,
        px - box.left - frame.cx * box.width / photo.width);
      const delta = (bearing(event.clientX, event.clientY) - bearing(x, y)) * 180 / Math.PI;
      const step = event.shiftKey ? 15 : 1;
      const angle = Math.round((frame.angle + delta) / step) * step;
      setFrame(item, { ...frame, angle: (angle + 540) % 360 - 180 });
    } else {
      setFrame(item, resizeFrame(frame, index, dx * photo.width, dy * photo.height));
    }
    refreshSelection(item);
  }

  function finishHandle(cancel = false) {
    if (!adjustment) return;
    const { item, snapshot } = adjustment;
    adjustment = undefined;
    const original = snapshot[selected];
    if (cancel) Object.assign(item, original);
    else if ((item.angle || 0) !== (original.angle || 0) ||
      item.points.some(([x, y], i) => x !== original.points[i][0] || y !== original.points[i][1])) remember(snapshot);
    refreshSelection(annotations[selected]);
    controls();
  }

  viewport.addEventListener('pointermove', dragHandle);
  viewport.addEventListener('pointerup', event => {
    if (adjustment?.id !== event.pointerId) return;
    dragHandle(event);
    finishHandle();
  });
  viewport.addEventListener('lostpointercapture', event => {
    if (adjustment?.id === event.pointerId) finishHandle(true);
  });

  function nudge(event, item, index) {
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!delta || busy || adjustment || touchTransform || gesture || pan) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const dx = delta[0] * step, dy = delta[1] * step;
    const snapshot = structuredClone(annotations);
    if (item.tool === 'brush') {
      translateBrush(item, snapshot[selected], dx / photo.width, dy / photo.height);
    } else if (item.tool !== 'rectangle') {
      item.points = moveHandle(item, item.points, index, dx / photo.width, dy / photo.height);
    } else {
      const frame = frameOf(item);
      if (index === 4) frame.angle = clamp(frame.angle + dx - dy, -180, 180);
      else if (index === -1) { frame.cx += dx; frame.cy += dy; }
      if (!setFrame(item, index >= 0 && index !== 4 ? resizeFrame(frame, index, dx, dy) : frame)) return;
    }
    remember(snapshot);
    refreshSelection(item);
  }

  function paintHandles(item) {
    const handles = $('targetHandles');
    handles.replaceChildren();
    $('angleField').hidden = item?.tool !== 'rectangle' || wholeImage(item);
    if (!item || wholeImage(item)) return;
    handleNames[item.tool].forEach((name, index) => {
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = index > 4 ? 'handle edge' : 'handle';
      if (index === 4) {
        handle.classList.add('rotate');
        handle.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 6.7M20 4v7h-7"/></svg>';
      }
      handle.dataset.point = index;
      handle.setAttribute('aria-label', name);
      handle.title = name;
      handle.onpointerdown = event => beginHandle(event, item, index);
      handle.onkeydown = event => nudge(event, item, index);
      handles.append(handle);
    });
    placeHandles(item);
  }

  function placeNotePanel() {
    const panel = $('notePanel');
    const item = annotations[selected];
    const docking = narrow.matches && view === 'editor' && item && !panel.hidden;
    const size = $('sizeField');
    const slot = docking ? $('noteSize') : $('canvasSize');
    if (size.parentElement !== slot) slot.append(size);
  }
  narrow.addEventListener('change', placeNotePanel);

  function noteDescription(item) {
    return item.text.trim() || ($('taskText').value.trim() ? '使用共用要求' : '填写修改说明');
  }

  function renderNotes() {
    paintMarkers();
    const notes = $('notes');
    notes.replaceChildren();
    annotations.forEach((item, index) => {
      const entry = document.createElement('li');
      const button = document.createElement('button');
      const num = document.createElement('span');
      const description = document.createElement('span');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(index === selected));
      num.className = 'num';
      num.textContent = String(index + 1);
      description.textContent = noteDescription(item);
      button.append(num, description);
      button.title = description.textContent;
      button.onclick = () => openNote(index, true);
      entry.append(button);
      notes.append(entry);
    });
    const item = annotations[selected];
    $('noteCount').value = !annotations.length || annotations.some(wholeImage) ? '整图' : String(annotations.length) + ' 处';
    $('noNotes').hidden = Boolean(annotations.length);
    notes.hidden = Boolean(item && annotations.length === 1);
    $('sharedSummary').hidden = !item || !$('taskText').value.trim();
    $('sharedSummary').textContent = '共用要求 · ' + $('taskText').value.trim();
    $('taskPanel').hidden = Boolean(item);
    $('taskLabel').textContent = annotations.length ? '共用要求（选填）' : '整图要求';
    $('taskText').placeholder = annotations.length ? '例如，保持原来的颜色和材质' : '例如，换成白底，保留自然阴影';
    $('notePanel').hidden = !item;
    $('reverse').hidden = item?.tool !== 'arrow';
    if (item?.tool !== 'brush' && ['erase', 'moveBrush'].includes(drawingTool)) selectTool('brush');
    $('moveBrush').hidden = item?.tool !== 'brush';
    $('doneNote').textContent = item?.tool === 'brush' ? '另起一处' : '共用要求';
    if (item) {
      $('noteLabel').textContent = wholeImage(item) ? '整图修改说明' : '区域 ' + (selected + 1) + ' 的修改说明';
      $('noteText').value = item.text;
      $('noteText').placeholder = annotations.length > 1 ? '第 ' + (selected + 1) + ' 处想怎么改？' : '这里想怎么改？';
    }
    paintHandles(item);
    positionMarkers();
    syncSize();
    placeNotePanel();
    controls();
    drawOverlay();
  }

  function openNote(index, center = false, focus = true) {
    if (busy) return;
    selected = index;
    const item = annotations[index];
    noteEditing = false;
    resizingNote = undefined;
    if (item) {
      const tool = { rectangle: 'rectangle', point: 'arrow', arrow: 'arrow', brush: 'brush' }[item.tool];
      if (tool) selectTool(tool);
      if (center) {
        const [u, v] = anchor(item);
        const { x, y } = atViewport();
        const box = $('sheet').getBoundingClientRect();
        viewport.scrollLeft += box.left + u * box.width - x;
        viewport.scrollTop += box.top + v * box.height - y;
      }
    }
    renderNotes();
    if (item && focus) {
      $('noteText').focus({ preventScroll: true });
      if (narrow.matches) $('noteText').scrollIntoView({ block: 'nearest' });
    }
    if (item && annotations.length > 1) {
      const entry = $('notes').children[index], list = $('notes');
      const pos = entry.getBoundingClientRect(), bounds = list.getBoundingClientRect();
      list.scrollLeft += Math.min(pos.left - bounds.left, 0) + Math.max(pos.right - bounds.right, 0);
    }
  }

  $('noteText').oninput = () => {
    if (selected === null) return;
    if (!noteEditing) {
      remember();
      noteEditing = true;
    }
    const item = annotations[selected];
    item.text = $('noteText').value;
    changed(180);
    const button = $('notes').children[selected].firstElementChild;
    button.lastElementChild.textContent = button.title = noteDescription(item);
    controls();
  };
  $('noteText').onblur = () => { noteEditing = false; };
  $('taskText').oninput = () => {
    changed(180);
    annotations.forEach((item, index) => {
      const button = $('notes').children[index].firstElementChild;
      button.lastElementChild.textContent = button.title = noteDescription(item);
    });
    controls();
  };
  $('sharedSummary').onclick = () => { openNote(null); $('taskText').focus(); };
  $('moveBrush').onclick = () => {
    selectTool(drawingTool === 'moveBrush' ? 'brush' : 'moveBrush');
    viewport.focus({ preventScroll: true });
  };
  $('doneNote').onclick = () => {
    const editShared = annotations[selected]?.tool !== 'brush';
    openNote(null);
    (editShared ? $('taskText') : viewport).focus({ preventScroll: true });
    changed();
  };
  $('removeNote').onclick = () => {
    remember();
    annotations.splice(selected, 1);
    openNote(null);
    viewport.focus({ preventScroll: true });
  };
  $('reverse').onclick = () => {
    remember();
    annotations[selected].points.reverse();
    renderNotes();
  };

  function touchGeometry() {
    const [first, second] = touches.values();
    return {
      clientX: (first.clientX + second.clientX) / 2,
      clientY: (first.clientY + second.clientY) / 2,
      distance: Math.max(1, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)),
    };
  }

  viewport.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' || busy) return;
    touches.set(event.pointerId, event);
    if (touches.size < 2) return;
    event.preventDefault();
    event.stopPropagation();
    viewport.setPointerCapture(event.pointerId);
    gesture = undefined;
    pan = undefined;
    finishHandle(true);
    touchTransform = true;
    pinch = touchGeometry();
    viewport.removeAttribute('data-panning');
    viewport.setAttribute('data-pinching', '');
    drawOverlay();
    controls();
  }, true);

  viewport.addEventListener('pointermove', event => {
    if (!touches.has(event.pointerId)) return;
    touches.set(event.pointerId, event);
    if (!touchTransform) return;
    event.stopPropagation();
    if (!pinch || touches.size < 2) return;
    const next = touchGeometry();
    zoom = clamp(zoom * next.distance / pinch.distance, 1, 12);
    sizeImage(pinch, next);
    pinch = next;
  }, true);

  function releaseTouch(event) {
    if (!touches.delete(event.pointerId) || !touchTransform) return;
    event.stopPropagation();
    pinch = touches.size >= 2 ? touchGeometry() : undefined;
    if (touches.size) return;
    touchTransform = false;
    viewport.removeAttribute('data-pinching');
    changed(120);
    controls();
  }
  viewport.addEventListener('pointerup', releaseTouch, true);
  viewport.addEventListener('pointercancel', releaseTouch, true);

  viewport.addEventListener('pointerdown', event => {
    if (gesture || pan || adjustment || touchTransform || !(event.button === 1 || (event.button === 0 && (holdingSpace || drawingTool === 'pan')))) return;
    event.preventDefault();
    event.stopPropagation();
    viewport.focus({ preventScroll: true });
    viewport.setPointerCapture(event.pointerId);
    pan = { id: event.pointerId, x: event.clientX + viewport.scrollLeft, y: event.clientY + viewport.scrollTop };
    viewport.toggleAttribute('data-panning', true);
  }, true);
  viewport.addEventListener('pointermove', event => {
    if (pan?.id !== event.pointerId) return;
    if (!event.buttons) return stopPan();
    viewport.scrollTo(pan.x - event.clientX, pan.y - event.clientY);
  });
  function stopPan(event) {
    if (!pan || (event?.pointerId !== undefined && event.pointerId !== pan.id)) return;
    pan = undefined;
    viewport.removeAttribute('data-panning');
    changed(120);
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) viewport.addEventListener(name, stopPan);
  window.addEventListener('blur', () => {
    stopPan();
    holdingSpace = false;
    setPan();
    finishHandle(true);
  });

  canvas.addEventListener('pointermove', event => {
    if (touchTransform || pan || adjustment || event.pointerType === 'touch') return;
    canvas.toggleAttribute('data-move', drawingTool === 'moveBrush' || (!gesture && hitRectangle(event) !== -1));
    if (drawingTool !== 'brush' && drawingTool !== 'erase') return;
    const tip = $('brushTip');
    const [u, v] = imagePoint(event);
    tip.style.left = u * 100 + '%';
    tip.style.top = v * 100 + '%';
    tip.style.width = $('size').value + 'px';
    tip.hidden = false;
  });
  canvas.addEventListener('pointerleave', () => { $('brushTip').hidden = true; });

  canvas.addEventListener('pointerdown', event => {
    if (busy || gesture || adjustment || touchTransform || event.button !== 0 || drawingTool === 'pan') return;
    if (drawingTool === 'moveBrush') return beginHandle(event, annotations[selected], 0);
    const index = hitRectangle(event);
    if (index !== -1) {
      if (index !== selected) openNote(index, false, false);
      beginHandle(event, annotations[index], -1);
      return;
    }
    const brush = drawingTool === 'brush' || drawingTool === 'erase';
    const appendTo = brush && annotations[selected]?.tool === 'brush' ? selected : null;
    if (drawingTool === 'erase' && appendTo === null) return;
    if (appendTo === null && annotations.length >= maxNotes) return notice('每单最多 8 处批注。', true);
    viewport.focus({ preventScroll: true });
    if (appendTo === null) {
      selected = null;
      renderNotes();
    }
    canvas.setPointerCapture(event.pointerId);
    const at = imagePoint(event);
    const diameter = Math.min(1, Number($('size').value) / $('sheet').clientWidth);
    gesture = {
      id: event.pointerId, tool: brush ? 'brush' : drawingTool, diameter, appendTo, erase: drawingTool === 'erase',
      points: brush ? [at] : [at, at],
    };
    redrawSoon();
    controls();
  });

  function moveGesture(event) {
    if (gesture?.id !== event.pointerId) return;
    const end = imagePoint(event);
    if (gesture.tool !== 'brush') gesture.points[1] = end;
    else if (end.every((value, i) => value === gesture.points.at(-1)[i])) return;
    else if (gesture.points.length < 1500) gesture.points.push(end);
    else gesture.points[1499] = end;
    redrawSoon();
  }
  canvas.addEventListener('pointermove', moveGesture);
  canvas.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    moveGesture(event);
    const { tool, points, diameter, appendTo, erase } = gesture;
    gesture = undefined;
    if (appendTo !== null) {
      const line = { points, diameter, erase };
      if (JSON.stringify(annotations).length + JSON.stringify(line).length > 449950) {
        notice('笔画过多，请撤销几笔或分两次修改。', true);
        controls();
        drawOverlay();
        return;
      }
      remember();
      (annotations[appendTo].strokes ??= []).push(line);
      notice();
      renderNotes();
      return;
    }
    const [first, end] = points;
    const box = canvas.getBoundingClientRect();
    const dx = end ? Math.abs(end[0] - first[0]) * box.width : 0;
    const dy = end ? Math.abs(end[1] - first[1]) * box.height : 0;
    const focus = tool !== 'brush' && event.pointerType !== 'touch';
    if (tool === 'arrow' && Math.hypot(dx, dy) < 5) addNote({ tool: 'point', points: [end], diameter }, focus);
    else if (tool !== 'rectangle' || (dx >= 2 && dy >= 2)) addNote({ tool, points, diameter }, focus);
    else notice('请拖出一个框，或用「指向」点一下要改的位置。');
    controls();
    drawOverlay();
  });
  canvas.addEventListener('lostpointercapture', event => {
    if (gesture?.id !== event.pointerId) return;
    gesture = undefined;
    controls();
    drawOverlay();
  });

  viewport.addEventListener('keydown', event => {
    const item = annotations[selected];
    if (event.target === viewport && item?.tool === 'rectangle' && drawingTool === 'rectangle' && !wholeImage(item)) {
      nudge(event, item, -1);
    }
    if (event.target === viewport && item?.tool === 'brush' && drawingTool !== 'pan') nudge(event, item, 0);
    if (event.code !== 'Space' || event.target !== viewport) return;
    event.preventDefault();
    holdingSpace = true;
    setPan();
  });
  viewport.addEventListener('blur', () => { holdingSpace = false; setPan(); });
  window.addEventListener('keyup', event => {
    if (event.code === 'Space') { holdingSpace = false; setPan(); }
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && gesture) {
      event.preventDefault();
      gesture = undefined;
      drawOverlay();
      controls();
      void flushDraft();
      return;
    }
    if (event.key === 'Escape' && adjustment) {
      event.preventDefault();
      finishHandle(true);
      return;
    }
    if (view === 'editor' && selected !== null && event.key === 'Escape' && !event.isComposing &&
      !document.querySelector('dialog[open]') && !moreMenu.matches(':popover-open')) {
      event.preventDefault();
      openNote(null);
      viewport.focus({ preventScroll: true });
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.target.closest?.('textarea,input,dialog')) return;
    const key = event.key.toLowerCase();
    if (view !== 'editor' || !['z', 'y'].includes(key)) return;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) $('redo').click();
    else $('undo').click();
  });
  $('noteText').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      $('doneNote').click();
    }
  });

  const pending = new Map();
  let nextRequest = 0;
  function request(method, params, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const id = ++nextRequest;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('等候 Codex 确认超时。'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timeout });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  }

  function setTheme(theme) {
    if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const { id, result, error, method, params } = event.data;
    if (method === 'ui/notifications/host-context-changed') setTheme(params?.theme);
    if (method === 'ui/notifications/tool-result' && params?.structuredContent?.id) {
      hostId = params.structuredContent.id;
      if (connected && view === 'empty' && !busy) void showRecord(hostId);
    }
    const callback = pending.get(id);
    if (!callback) return;
    pending.delete(id);
    clearTimeout(callback.timeout);
    if (error) callback.reject(new Error(error.message || 'Codex 未确认请求。'));
    else callback.resolve(result);
  });

  async function callTool(name, args = {}, timeout) {
    const response = await request('tools/call', { name, arguments: args }, timeout);
    if (!response || response.isError) throw new Error(response?.content?.[0]?.text || 'Codex 未返回结果。');
    return response;
  }

  const getJob = async id => (await callTool('get_product_image_edit', id ? { id } : {})).structuredContent;
  const setStatus = async (id, status) => (await callTool('set_product_image_edit_status', { id, status })).structuredContent;

  async function preview(id, asset) {
    const response = await callTool('get_product_image_edit_asset', { id, asset, mode: 'preview' });
    const image = response.content?.find(item => item.type === 'image');
    if (!image) throw new Error('无法读取预览。');
    return 'data:' + image.mimeType + ';base64,' + image.data;
  }

  function randomId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  function encoded(url) {
    return url.split(',', 2)[1];
  }

  async function exportMask() {
    const mask = document.createElement('canvas');
    mask.width = photo.width;
    mask.height = photo.height;
    const target = mask.getContext('2d');
    target.strokeStyle = target.fillStyle = '#fff';
    annotations.forEach(item => drawRegion(target, item));
    const blob = await new Promise(resolve => mask.toBlob(resolve, 'image/png'));
    if (!blob || blob.size > maxBytes) throw new Error('选区保存失败，请减少选区复杂度再试。');
    return encoded(await readImage(blob));
  }

  async function sendDraft() {
    if (!connected || $('primary').disabled) return;
    const instruction = $('taskText').value.trim();
    if (!instruction) {
      if (!annotations.length) return $('taskText').focus();
      const missing = annotations.findIndex(item => !item.text.trim());
      if (missing !== -1) return openNote(missing, true);
    }
    const items = annotations.length ? annotations : [{ tool: 'rectangle', points: [[0, 0], [1, 1]], text: '' }];
    const whole = items.length === 1 && wholeImage(items[0]);
    busy = true;
    controls();
    notice('正在保存标注单…');
    try {
      await flushDraft();
      draftId ??= randomId();
      const id = draftId;
      const args = { id, name: photo.name, annotations: JSON.stringify(items), instruction };
      if (!whole) args.mask = await exportMask();
      if (photo.forceNew) args.forceNew = true;
      if (photo.from) args.from = photo.from;
      else args.source = encoded(photo.url);
      if (reference?.from) args.referenceFrom = reference.from;
      else if (reference) { args.reference = encoded(reference.url); args.referenceName = reference.name; }
      const saved = (await callTool('prepare_product_image_edit', args, 45_000)).structuredContent;
      if (saved?.id === id || (saved?.reused && saved.status === 'complete')) {
        await clearDraft().catch(() => { /* The saved job takes priority over draft cleanup. */ });
      }
      if (saved?.reused && saved.status === 'complete') {
        displayRecord(saved, { source: photo.url, reference: reference?.url });
        notice('已找回同样要求的终稿。');
        return;
      }
      if (saved?.id !== id) throw new Error('Codex 未确认保存标注单。');
      displayRecord({
        id, name: photo.name, width: photo.width, height: photo.height, annotations: structuredClone(items), instruction,
        referenceName: reference?.name, status: saved.status, createdAt: Date.now(),
      }, { source: photo.url, reference: reference?.url });
      if (saved.status === 'prepared') await transmit();
      else await refreshRecord();
    } catch (error) {
      notice(error.message, true);
    } finally {
      busy = false;
      controls();
      if (view === 'run') { renderRecord(); schedulePoll(); }
    }
  }

  async function transmit() {
    if (transmitting || view !== 'run') return;
    const id = record.id;
    transmitting = true;
    renderRecord();
    notice('正在发送到当前对话…');
    try {
      // Recheck before a manual retry in case delivery succeeded after timeout.
      if (reopenedRun || !busy) {
        const latest = await getJob(id);
        if (record?.id !== id || view !== 'run') return;
        if (!latest?.id) throw new Error('暂时无法核对这单的状态。');
        record = latest;
        if (!reopenedRun && latest.status !== 'prepared') {
          notice('这单已有处理记录，无需重发。');
          return;
        }
        if (['complete', 'failed'].includes(latest.status)) {
          notice();
          return;
        }
      }
      const current = record;
      const text = [
        '请用 $product-image-annotation:product-image-workbench 执行商品图修改。标注单 ' + id + '。',
        '调用 read_product_image_edit 读取本单要求和裁片。已有终稿就直接展示，否则用当前对话的内置 ImageGen 生成一张候选图。',
        '核对修改和保留项，调用 finish_product_image_edit，回写同一单并在当前聊天附上下载链接。',
        '确认无法完成时，调用 set_product_image_edit_status 标记 failed 并给出具体原因。',
        ...(current.instruction ? ['共用要求：' + current.instruction] : []),
        ...current.annotations.map(({ text }, i) => (i + 1) + '. ' + (text.trim() || '按共用要求修改')),
      ].join('\n');
      const response = await request('ui/message', {
        role: 'user', content: [{ type: 'text', text }],
        _meta: { 'openai/message': { target: 'active', send: true } },
      });
      if (response?.isError) throw new Error('Codex 尚未确认收到了这条消息。');
      if (record?.id !== id || view !== 'run') return;
      reopenedRun = false;
      if (record.status === 'prepared') record = { ...record, status: 'submitted' };
      renderRecord();
      notice();
      try {
        const saved = await setStatus(id, 'submitted');
        if (record?.id === id && view === 'run' && saved) {
          record = saved;
          renderRecord();
        }
      } catch {
        // The host already acknowledged delivery. Do not send a second message.
        notice('消息已发出。记录正在等候同步。');
      }
    } catch (error) {
      if (record?.id === id && view === 'run') notice(error.message + ' 请先核对聊天，再决定是否重发。', true);
    } finally {
      transmitting = false;
      if (view === 'run') renderRecord();
      schedulePoll();
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (view !== 'run' || ['failed', 'complete'].includes(record?.status) || document.hidden) return;
    pollTimer = setTimeout(refreshRecord, record?.status === 'prepared' ? 2500 : 1200);
  }

  function renderRecord() {
    const [label, details] = statuses[record.status] ?? statuses.submitted;
    const canResume = reopenedRun && ['submitted', 'processing'].includes(record.status);
    $('runStatus').textContent = canResume ? '本单尚未回图' : label;
    $('runStatus').dataset.state = record.status;
    $('runDetail').textContent = canResume ? '原图和批注已找回。如果原对话已停止运行，可继续这一单。'
      : record.status === 'failed' && record.reason ? record.reason : details;
    $('retrySend').hidden = record.status !== 'prepared' && !canResume;
    $('retrySend').disabled = transmitting || busy;
    $('retrySend').textContent = canResume ? '继续这单' : '重新发送';
    $('retrySend').classList.toggle('primary', canResume);
    $('compare').hidden = record.status !== 'complete';
    $('editResult').hidden = record.status !== 'complete';
    $('refreshRun').hidden = record.status === 'complete';
    $('runRef').hidden = !recordImages.reference;
    if (recordImages.reference) $('runRefImage').src = recordImages.reference;
    else $('runRefImage').removeAttribute('src');
    controls();
    if (record.status === 'complete' && !recordImages.result) void updateResultPreview(record.id);
  }

  async function updateResultPreview(id) {
    if (recordImages.loading) return;
    const images = recordImages;
    images.loading = true;
    try {
      const image = await preview(id, 'result');
      if (recordImages !== images || view !== 'run') return;
      images.result = image;
      showAsset('result');
    } catch (error) {
      if (recordImages === images && view === 'run') {
        $('refreshRun').hidden = false;
        notice(error.message + ' 可刷新状态重试。', true);
      }
    } finally {
      images.loading = false;
    }
  }

  function showAsset(asset) {
    const split = asset === 'comparison';
    const display = split ? 'result' : asset;
    if (!recordImages[display] || (split && !recordImages.source)) return;
    $('runPhoto').src = recordImages[display];
    $('runPhoto').alt = display === 'result' ? '本单修改终稿' : '本单原图';
    $('comparison').hidden = !split;
    if (split) $('comparisonOriginal').src = recordImages.source;
    else $('comparisonOriginal').removeAttribute('src');
    $('showOriginal').setAttribute('aria-pressed', String(asset === 'source'));
    $('showComparison').setAttribute('aria-pressed', String(split));
    $('showResult').setAttribute('aria-pressed', String(asset === 'result'));
    controls();
  }

  function sizeResult() {
    if (view !== 'run' || !record) return;
    const box = $('runImage');
    const scale = Math.min(box.clientWidth / record.width, box.clientHeight / record.height);
    $('runSheet').style.width = record.width * scale + 'px';
    $('runSheet').style.height = record.height * scale + 'px';
  }

  function updateDivider() {
    const slider = $('compareSlider');
    $('comparison').style.setProperty('--split', slider.value + '%');
    slider.setAttribute('aria-valuetext', '左侧原图 ' + slider.value + '%');
  }
  $('showOriginal').onclick = () => showAsset('source');
  $('showComparison').onclick = () => showAsset('comparison');
  $('showResult').onclick = () => showAsset('result');
  $('compareSlider').oninput = updateDivider;
  new ResizeObserver(sizeResult).observe($('runImage'));

  function displayRecord(next, images, reopened = false) {
    ++change;
    record = next;
    recordImages = images;
    reopenedRun = reopened;
    $('runId').textContent = next.id;
    $('runInstruction').hidden = !next.instruction;
    $('runInstruction').textContent = (next.annotations.some(wholeImage) ? '整图要求：' : '共用要求：') + (next.instruction || '');
    $('runNotes').hidden = !next.annotations.some(item => item.text.trim());
    $('runNotes').replaceChildren(...next.annotations.map(({ text }) => {
      const item = document.createElement('li');
      item.textContent = text.trim() || '按共用要求修改';
      return item;
    }));
    show('run');
    $('compareSlider').value = 50;
    updateDivider();
    sizeResult();
    showAsset(images.result ? 'result' : 'source');
    renderRecord();
    window.scrollTo(0, 0);
    schedulePoll();
  }

  async function showRecord(id) {
    const generation = ++change;
    notice('正在找回标注单…');
    try {
      const job = await getJob(id);
      if (!job?.id) throw new Error('找不到这条标注单。');
      const [source, result, extra] = await Promise.all([
        preview(id, 'source'),
        job.status === 'complete' ? preview(id, 'result') : undefined,
        job.referenceName ? preview(id, 'reference') : undefined,
      ]);
      if (generation !== change) return;
      displayRecord(job, { source, result, reference: extra }, true);
      notice();
    } catch (error) {
      if (generation === change) notice(error.message, true);
    }
  }

  async function refreshRecord() {
    if (view !== 'run' || loadingStatus) return;
    const id = record.id;
    loadingStatus = true;
    $('refreshRun').disabled = true;
    try {
      const latest = await getJob(id);
      if (view !== 'run' || record?.id !== id || !latest) return;
      // A late save acknowledgement may leave the file at prepared briefly.
      if (latest.status === 'prepared' && record.status === 'submitted') return;
      if (latest.status !== record.status) notice();
      record = latest;
      renderRecord();
    } catch {
      if (view === 'run' && record?.id === id) notice('暂时无法刷新状态。已保存的标注单仍可找回。', true);
    } finally {
      loadingStatus = false;
      $('refreshRun').disabled = false;
      schedulePoll();
    }
  }
  $('refreshRun').onclick = refreshRecord;
  $('retrySend').onclick = transmit;
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshRecord(); });

  async function keepEditing(useResult) {
    const asset = useResult ? 'result' : 'source';
    const current = record;
    let url = recordImages[asset];
    if (!url) {
      try { url = await preview(current.id, asset); }
      catch (error) { return notice(error.message, true); }
    }
    if (record?.id !== current.id || view !== 'run' || !(await allowReplace())) return;
    if (record?.id !== current.id || view !== 'run') return;
    editPhoto({
      url, width: current.width, height: current.height, name: current.name, from: { id: current.id, asset },
      forceNew: !useResult && current.status === 'complete',
    }, useResult ? [] : current.annotations, current.referenceName && {
      url: recordImages.reference, name: current.referenceName, from: current.id,
    }, useResult ? '' : current.instruction);
    changed();
    if (!useResult) notice('已恢复这单的原图和批注。');
  }
  $('editAgain').onclick = () => keepEditing(false);
  $('editResult').onclick = () => keepEditing(true);

  async function download() {
    if (!canDownload || !record.downloadInPanel) {
      return notice('可从当前 Codex 回复中的下载链接保存全尺寸 PNG。');
    }
    $('primary').disabled = true;
    try {
      const reply = await callTool('get_product_image_edit_asset', { id: record.id, asset: 'result', mode: 'download' }, 45_000);
      const result = await request('ui/download-file', { contents: reply.content }, 120_000);
      notice(result?.isError ? '下载未确认，可重试或使用 Codex 回复里的链接。' : '已请求保存终稿。');
    } catch (error) {
      notice(error.message, true);
    } finally {
      controls();
    }
  }
  $('primary').onclick = () => view === 'run' ? download() : sendDraft();

  $('historyButton').onclick = async () => {
    await flushDraft();
    if (view === 'editor' && $('saveStatus').hasAttribute('data-error')) return notice('草稿尚未保存。请先点击左上角重试。', true);
    $('restoreDraft').hidden = view === 'editor' || !revision;
    const dialog = $('history');
    $('historyList').textContent = '正在读取…';
    $('historyMessage').textContent = '';
    dialog.showModal();
    try {
      const { jobs } = await getJob();
      $('historyList').replaceChildren();
      if (!jobs.length) {
        $('historyList').textContent = '可用聊天中的标注单编号找回。';
        return;
      }
      for (const job of jobs) {
        const button = document.createElement('button');
        const label = document.createElement('span');
        const status = document.createElement('span');
        button.type = 'button';
        label.textContent = job.name;
        const summary = document.createElement('small');
        summary.textContent = new Date(job.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' · ' +
          (job.annotations.find(item => item.text.trim())?.text || job.instruction || '');
        label.append(summary);
        status.textContent = (statuses[job.status] ?? statuses.submitted)[0];
        status.className = 'small';
        button.append(label, status);
        button.onclick = async () => {
          dialog.close();
          void showRecord(job.id);
        };
        $('historyList').append(button);
      }
    } catch (error) {
      $('historyList').textContent = error.message;
    }
  };
  $('findForm').onsubmit = async event => {
    event.preventDefault();
    const id = $('jobLookup').value.trim();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
      $('historyMessage').textContent = '请粘贴聊天里的完整标注单编号。';
      return;
    }
    $('history').close();
    void showRecord(id);
  };

  async function connect() {
    try {
      const host = await request('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: 'product-image-annotation', version: '0.4.8' },
        appCapabilities: {},
      });
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
      setTheme(host?.hostContext?.theme);
      connected = true;
      canDownload = Boolean(host?.hostCapabilities?.downloadFile);
      controls();
      if (view !== 'empty' || change) { void flushDraft(); return; }
      if (hostId) await showRecord(hostId);
      else {
        if (await restoreDraft() || change) return;
        const { jobs } = await getJob();
        if (!change && view === 'empty' && jobs[0]) await showRecord(jobs[0].id);
      }
    } catch (error) {
      if (!connected) {
        notice('暂时连不上 Codex。批注还在，点击右上角重新连接。', true);
        $('reconnect').hidden = false;
        $('primary').hidden = true;
        $('historyButton').hidden = true;
      } else notice('暂时无法读取记录，请点「修图记录」重试。', true);
    }
  }

  $('reconnect').onclick = async () => {
    $('reconnect').hidden = true;
    $('historyButton').hidden = false;
    notice();
    await connect();
  };
  $('historyButton').hidden = !embedded;
  $('previewOnly').hidden = embedded;
  controls();
  if (embedded) void connect();
})();
