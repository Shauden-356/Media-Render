// Imadia download page: picks the right installer for this computer, shows the Terms before any
// download starts, and fills in the latest version and file sizes from GitHub.
(() => {
  'use strict';

  const REPO = 'Shauden-356/Media-Render';
  const FILES = {
    macArm: { file: 'Imadia-mac-arm64.dmg', label: 'Download for Mac (Apple silicon)', system: 'a Mac with Apple silicon' },
    macIntel: { file: 'Imadia-mac-x64.dmg', label: 'Download for Mac (Intel)', system: 'a Mac with an Intel processor' },
    win: { file: 'Imadia-win-x64.exe', label: 'Download for Windows', system: 'Windows' },
    android: { file: 'Imadia-android-arm64.apk', label: 'Download for Android', system: 'Android phones and tablets' },
    androidAny: { file: 'Imadia-android.apk', label: 'Download for Android', system: 'any Android device' },
    chromeos: { file: 'Imadia-linux-amd64.deb', label: 'Download for Chromebook', system: 'Chromebooks with Linux turned on' },
    chromeosArm: { file: 'Imadia-linux-arm64.deb', label: 'Download for Chromebook (ARM)', system: 'ARM Chromebooks with Linux turned on' },
    linux: { file: 'Imadia-linux-amd64.deb', label: 'Download for Linux (.deb)', system: 'Ubuntu, Debian and Mint (64-bit Intel/AMD)' },
    linuxArm: { file: 'Imadia-linux-arm64.deb', label: 'Download for Linux (.deb, ARM)', system: 'Ubuntu, Debian and Mint on ARM' },
  };
  // Extra files the page lists (not picked automatically).
  const OTHER = ['Imadia-linux-x86_64.AppImage', 'Imadia-linux-arm64.AppImage'];
  const ALLOWED = new Set([...Object.values(FILES).map((f) => f.file), ...OTHER]);
  const downloadUrl = (file) => `https://github.com/${REPO}/releases/latest/download/${encodeURIComponent(file)}`;
  const $ = (id) => document.getElementById(id);
  let missing = null; // files the latest release doesn't have yet (Set), once known

  // Until a release includes a file (e.g. the Linux or Android app), its buttons say so instead of leading nowhere.
  function markMissing() {
    if (!missing) return;
    for (const b of document.querySelectorAll('button[data-file]')) {
      if (!b.dataset.file || !missing.has(b.dataset.file)) continue;
      b.disabled = true;
      b.dataset.file = '';
      const size = b.querySelector('.size');
      if (size) size.textContent = 'Coming soon';
      if (b.id === 'primary') b.textContent = 'This version is coming soon';
    }
  }

  // ---- Which computer is this? ------------------------------------------------

  // Mac processor: Chrome and Edge say it outright; otherwise the graphics chip's name tells
  // (Apple M… = Apple silicon; Intel/AMD = Intel Mac). Most Macs sold since 2020 are Apple silicon.
  async function macKind() {
    try {
      if (navigator.userAgentData?.getHighEntropyValues) {
        const { architecture } = await navigator.userAgentData.getHighEntropyValues(['architecture']);
        if (architecture === 'arm') return { key: 'macArm', sure: true };
        if (architecture === 'x86') return { key: 'macIntel', sure: true };
      }
    } catch { /* not available */ }
    try {
      const gl = document.createElement('canvas').getContext('webgl');
      const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      const gpu = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
      if (/Apple M\d/i.test(gpu)) return { key: 'macArm', sure: true };
      if (/Intel|AMD|Radeon|NVIDIA/i.test(gpu)) return { key: 'macIntel', sure: true };
    } catch { /* no WebGL */ }
    return { key: 'macArm', sure: false };
  }

  async function detect() {
    const ua = navigator.userAgent || '';
    const platform = navigator.userAgentData?.platform || navigator.platform || '';
    const touchMac = /Mac/i.test(platform) && navigator.maxTouchPoints > 1; // iPad asking for the desktop site
    if (/iPhone|iPad|iPod/i.test(ua) || touchMac) return { key: null, why: "Apple doesn't allow apps like Imadia on iPhone and iPad. It's available for Android, Mac, Windows, Linux and Chromebook." };
    if (/Android/i.test(ua)) {
      // 64-bit ARM covers nearly every phone; anything else gets the version that runs everywhere.
      const arch = /aarch64|arm64|armv8/i.test(ua + platform) || !/armv7|i686|x86/i.test(ua + platform) ? 'android' : 'androidAny';
      return { key: arch, sure: true };
    }
    if (/Win/i.test(platform) || /Windows/i.test(ua)) return { key: 'win', sure: true };
    if (/Mac/i.test(platform) || /Macintosh|Mac OS X/i.test(ua)) return macKind();
    // ChromeOS says "CrOS x86_64" or "CrOS aarch64"/"armv7l"; Linux browsers say x86_64 or aarch64.
    const arm = async () => {
      if (/aarch64|arm/i.test(ua + platform)) return true;
      try {
        const { architecture } = (await navigator.userAgentData?.getHighEntropyValues?.(['architecture'])) || {};
        return architecture === 'arm';
      } catch { return false; }
    };
    if (/CrOS/i.test(platform + ua)) return { key: (await arm()) ? 'chromeosArm' : 'chromeos', sure: true };
    if (/Linux|X11/i.test(platform + ua)) return { key: (await arm()) ? 'linuxArm' : 'linux', sure: true, linux: true };
    return { key: null, why: 'Pick your system below.' };
  }

  // ---- Terms before every download ---------------------------------------------

  const dialog = $('terms');
  const agree = $('agree');
  const go = $('go');
  let pending = '';

  function askFirst(file) {
    if (!ALLOWED.has(file)) return;
    pending = file;
    agree.checked = false;
    go.disabled = true;
    $('termsFile').textContent = file;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  // What to do once the file is downloaded (unsigned apps need one confirmation the first time).
  function showNextSteps(file) {
    const next = $('next');
    $('nextFile').textContent = file;
    $('nextMac').hidden = !file.startsWith('Imadia-mac');
    $('nextWin').hidden = !file.startsWith('Imadia-win');
    $('nextAndroid').hidden = !file.startsWith('Imadia-android');
    // A .deb from a Chromebook gets the ChromeOS steps; other Linux files the Linux ones.
    const chromebook = /CrOS/i.test(navigator.userAgent || '');
    $('nextChromeos').hidden = !(file.startsWith('Imadia-linux') && chromebook);
    $('nextLinux').hidden = !(file.startsWith('Imadia-linux') && !chromebook);
    // After the download has begun, so the browser's own download notice isn't hidden.
    setTimeout(() => (typeof next.showModal === 'function' ? next.showModal() : next.setAttribute('open', '')), 600);
  }

  agree.addEventListener('change', () => { go.disabled = !agree.checked; });
  go.addEventListener('click', () => {
    if (!agree.checked || !ALLOWED.has(pending)) return;
    const file = pending;
    pending = '';
    dialog.close();
    window.location.assign(downloadUrl(file));
    showNextSteps(file);
  });
  dialog.addEventListener('close', () => { pending = ''; });

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-file]');
    if (!btn) return;
    if (btn.dataset.file) askFirst(btn.dataset.file);
    else $('downloads').scrollIntoView({ behavior: 'smooth' });
  });

  // ---- Start -------------------------------------------------------------------

  detect().then((d) => {
    const primary = $('primary');
    const note = $('detected');
    if (!d.key) {
      note.textContent = d.why;
      primary.textContent = 'See all downloads';
      return;
    }
    const f = FILES[d.key];
    primary.dataset.file = f.file;
    primary.textContent = f.label;
    note.textContent = d.linux
      ? `For ${f.system}. Other distributions: use the AppImage below.`
      : d.sure
      ? `For ${f.system}. Other systems are listed below.`
      : `For ${f.system}. On an Intel Mac, choose "Mac with Intel" below.`;
    markMissing(); // in case the release check finished first
  });

  // Latest version and sizes (only text from GitHub's answer is shown, never markup).
  fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json' },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((rel) => {
      if (!rel || typeof rel.tag_name !== 'string') return;
      const version = rel.tag_name.replace(/^v/, '').replace(/[^0-9A-Za-z.\-]/g, '').slice(0, 20);
      const date = new Date(rel.published_at);
      $('meta').textContent = `Version ${version}` + (isNaN(date) ? '' : ` · released ${date.toLocaleDateString(undefined, { dateStyle: 'long' })}`);
      const names = new Set((Array.isArray(rel.assets) ? rel.assets : []).map((a) => a.name));
      missing = new Set([...ALLOWED].filter((f) => !names.has(f)));
      markMissing();
      for (const a of Array.isArray(rel.assets) ? rel.assets : []) {
        if (!ALLOWED.has(a.name) || !Number.isFinite(a.size)) continue;
        const el = document.querySelector(`[data-size="${CSS.escape(a.name)}"]`);
        if (el) el.textContent = `${Math.round(a.size / 1048576)} MB`;
      }
    })
    .catch(() => { /* offline or rate-limited: the page works without it */ });
})();
