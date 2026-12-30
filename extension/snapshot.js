// Loaded only by the extension's private offscreen document. Rasterize the
// public parts of the real popup, not a screen capture of the active tab.
async function asset(name) {
  const response = await fetch(chrome.runtime.getURL(name));
  if (!response.ok) throw new Error('Missing local asset');
  return response.text();
}

function svgData(source) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(source);
}

async function screenshot() {
  const [css, logo, scope] = await Promise.all([
    asset('popup.css'), asset('icons/radar.svg'), asset('scope.svg')
  ]);
  const shell = document.createElement('div');
  shell.lang = 'zh-CN';
  const main = document.createElement('main');
  shell.append(document.querySelector('.symbols').cloneNode(true), main);
  for (const selector of ['#home header', '.hero', '#home .section-title', '#featured', 'footer']) {
    main.append(document.querySelector(selector).cloneNode(true));
  }
  main.querySelectorAll('button, .x-link, #open-model').forEach(element => element.remove());
  main.querySelector('.logo').src = svgData(logo);
  // Measure the same elements that will be exported. Do not include any
  // composer controls, settings, account labels, toasts or private inputs.
  document.body.replaceChildren(shell);
  await document.fonts.ready;
  const width = shell.offsetWidth;
  const height = Math.ceil(shell.getBoundingClientRect().height);
  const style = document.createElement('style');
  style.textContent = css.replace('url("scope.svg")', 'url("' + svgData(scope) + '")')
    .replaceAll(':root', '.snapshot') + '\n.snapshot { background: #f5f8fd; }';
  shell.className = 'snapshot';
  shell.prepend(style);
  const markup = new XMLSerializer().serializeToString(shell);
  const source = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width * 3 +
    '" height="' + height * 3 + '" viewBox="0 0 ' + width + ' ' + height +
    '"><foreignObject width="100%" height="100%">' + markup + '</foreignObject></svg>';
  const image = new Image();
  image.src = svgData(source);
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width * 3;
  canvas.height = height * 3;
  canvas.getContext('2d').drawImage(image, 0, 0);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob || blob.size < 10000) throw new Error('Empty image');
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function listenForSnapshot(draw) {
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab || message.type !== 'render-image') return;
    Promise.resolve().then(() => draw(message.data)).then(screenshot)
      .then(png => respond({ png }), error => {
        console.error('Screenshot', error);
        respond({ error: '生成截图失败' });
      });
    return true;
  });
}
