/**
 * Retouche PDF
 *
 * Modifie le texte d'un PDF dans le navigateur :
 *   1. pdf.js affiche chaque page et fournit les morceaux de texte avec leur position ;
 *   2. ces morceaux sont regroupés en lignes, puis en paragraphes ;
 *   3. un paragraphe modifié est recouvert d'un rectangle de la couleur du fond
 *      et réécrit par-dessus, avec retour à la ligne automatique ;
 *   4. pdf-lib reproduit exactement la même mise en page dans le fichier exporté.
 *
 * Coordonnées : sauf mention contraire, elles sont exprimées dans le repère PDF
 * (origine en bas à gauche, unité = point).
 */
(() => {
  'use strict';

  // ==========================================================================
  // Configuration
  // ==========================================================================

  const PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  const BASE_SCALE = 1.3;
  const MIN_SCALE = 0.5;
  const MAX_SCALE = 4;
  const ZOOM_STEP = 1.2;

  const MIN_FONT_SIZE = 4;
  const MAX_FONT_SIZE = 144;

  /** Polices standard du PDF, avec leurs variantes [normal, gras, italique, gras italique]. */
  const STANDARD_FONTS = [
    {
      label: 'Helvetica (Arial)',
      css: 'Helvetica, Arial, sans-serif',
      variants: ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'],
    },
    {
      label: 'Times',
      css: "'Times New Roman', Times, serif",
      variants: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'],
    },
    {
      label: 'Courier',
      css: "'Courier New', Courier, monospace",
      variants: ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'],
    },
  ];

  const IMPORT_FONT_VALUE = '__import';
  const GLOBAL_FONT_PLACEHOLDER = 'Changer la police de tout le document…';

  // ==========================================================================
  // État et éléments de la page
  // ==========================================================================

  const state = {
    pdfBytes: null,
    fileName: 'document.pdf',
    pdf: null,
    pages: {},
    blocks: [],
    scale: BASE_SCALE,
    /** Polices pdf-lib servant à mesurer le texte (mêmes valeurs qu'à l'export). */
    metricFonts: null,
    metricDocument: null,
    customFonts: [],
    /** Paragraphes qui recevront la prochaine police importée. */
    pendingFontTargets: null,
  };

  const $ = (selector) => document.querySelector(selector);

  const dom = {
    fileInput: $('#file-input'),
    fileName: $('#file-name'),
    shiftBelow: $('#shift-below'),
    zoomIn: $('#zoom-in'),
    zoomOut: $('#zoom-out'),
    zoomLevel: $('#zoom-level'),
    saveButton: $('#save-button'),
    viewer: $('#viewer'),
    pages: $('#pages'),
    counter: $('#counter'),
    search: $('#search'),
    onlyModified: $('#only-modified'),
    globalFont: $('#global-font'),
    importFont: $('#import-font'),
    resetAll: $('#reset-all'),
    fontInput: $('#font-input'),
    list: $('#paragraph-list'),
    toast: $('#toast'),
  };

  // ==========================================================================
  // Utilitaires
  // ==========================================================================

  const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);

  const toCssColor = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`;
  const toHexColor = (rgb) => '#' + rgb.map((value) => value.toString(16).padStart(2, '0')).join('');
  const fromHexColor = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

  /** Écart entre la plus grande et la plus petite valeur. */
  const spread = (values) => Math.max(...values) - Math.min(...values);

  let toastTimer;
  function showStatus(message, duration) {
    dom.toast.textContent = message;
    dom.toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    if (duration) {
      toastTimer = setTimeout(() => dom.toast.classList.remove('is-visible'), duration);
    }
  }

  function downloadFile(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ==========================================================================
  // Polices
  // ==========================================================================

  // Une famille est soit l'index d'une police standard (nombre),
  // soit la clé d'une police importée (chaîne « U0 », « U1 »…).
  const isCustomFont = (family) => typeof family === 'string';
  const parseFamily = (value) => (/^\d$/.test(value) ? Number(value) : value);

  /** Nom de la police pdf-lib correspondant au style du paragraphe. */
  function fontKey(style) {
    if (isCustomFont(style.family)) return style.family;
    const variant = (style.bold ? 1 : 0) + (style.italic ? 2 : 0);
    return STANDARD_FONTS[style.family].variants[variant];
  }

  function fontCss(family) {
    return isCustomFont(family) ? `'Pdf${family}', sans-serif` : STANDARD_FONTS[family].css;
  }

  function fontOptionsHtml() {
    const standard = STANDARD_FONTS.map((font, index) => `<option value="${index}">${font.label}</option>`);
    const custom = state.customFonts.map((font) => `<option value="${font.key}">${escapeHtml(font.name)}</option>`);
    return [...standard, ...custom, `<option value="${IMPORT_FONT_VALUE}">Importer une police…</option>`].join('');
  }

  function refreshFontSelects() {
    document.querySelectorAll('select.font-select').forEach((select) => {
      const value = select.value;
      const placeholder = select === dom.globalFont ? `<option value="">${GLOBAL_FONT_PLACEHOLDER}</option>` : '';
      select.innerHTML = placeholder + fontOptionsHtml();
      select.value = value === IMPORT_FONT_VALUE ? '' : value;
    });
  }

  async function loadFontMetrics() {
    if (state.metricFonts) return;
    state.metricFonts = {};
    state.metricDocument = await PDFLib.PDFDocument.create();
    state.metricDocument.registerFontkit(fontkit);
    for (const font of STANDARD_FONTS) {
      for (const key of font.variants) {
        state.metricFonts[key] = await state.metricDocument.embedFont(PDFLib.StandardFonts[key]);
      }
    }
  }

  /** Charge une police .ttf/.otf pour l'aperçu et pour l'export. Renvoie sa clé, ou null. */
  async function importFont(file) {
    try {
      await loadFontMetrics();
      const data = new Uint8Array(await file.arrayBuffer());
      const key = 'U' + state.customFonts.length;

      state.metricFonts[key] = await state.metricDocument.embedFont(data.slice(), { subset: false });

      const fontFace = new FontFace('Pdf' + key, data.slice());
      await fontFace.load();
      document.fonts.add(fontFace);

      const name = file.name.replace(/\.(ttf|otf|woff2?)$/i, '');
      state.customFonts.push({ key, name, data });
      refreshFontSelects();
      showStatus(`Police ajoutée : ${name}`, 2500);
      return key;
    } catch (error) {
      showStatus(`Police illisible (${error.message || error})`, 4000);
      return null;
    }
  }

  const encodableChars = {};

  /** Remplace par « ? » les caractères que la police ne sait pas écrire. */
  function sanitizeText(text, key) {
    const cache = (encodableChars[key] ||= {});
    return Array.from(text.replace(/\t/g, ' '))
      .map((char) => {
        if (cache[char] === undefined) {
          try {
            state.metricFonts[key].encodeText(char);
            cache[char] = true;
          } catch {
            cache[char] = false;
          }
        }
        return cache[char] ? char : '?';
      })
      .join('');
  }

  const textWidth = (text, key, size) => state.metricFonts[key].widthOfTextAtSize(text, size);

  // ==========================================================================
  // Paragraphes : état et style
  // ==========================================================================

  const styleKey = (block) => [block.family, block.bold, block.italic, block.size, block.color.join()].join('|');
  const isModified = (block) => block.text !== block.originalText || styleKey(block) !== block.originalStyleKey;

  /** Interligne, proportionnel à la taille de police actuelle. */
  const lineHeight = (block) => (block.originalLeading * block.size) / block.originalSize;

  const findBlock = (id) => state.blocks.find((block) => block.id === id);
  const rowFor = (block) => dom.list.querySelector(`.paragraph[data-id="${block.id}"]`);

  function resetBlock(block) {
    block.text = block.originalText;
    Object.assign(block, block.originalStyle, { color: block.originalStyle.color.slice() });
  }

  // ==========================================================================
  // Ouverture et affichage du document
  // ==========================================================================

  async function openPdf(bytes, name) {
    state.pdfBytes = bytes;
    state.fileName = name;
    dom.fileName.textContent = name;
    showStatus('Lecture du PDF…');

    try {
      await loadFontMetrics();
      state.pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
    } catch (error) {
      showStatus(`Impossible de lire ce PDF (${error.message || error})`, 5000);
      return;
    }

    await renderDocument();
    dom.saveButton.disabled = false;

    const count = state.blocks.length;
    if (count) {
      showStatus(`${state.pdf.numPages} page(s), ${count} paragraphes trouvés`, 2500);
    } else {
      showStatus('Aucun texte trouvé : PDF scanné (image) ?', 6000);
    }
  }

  /**
   * Affiche toutes les pages.
   * @param {Object} preserved modifications à réappliquer, par identifiant de paragraphe (utile au zoom)
   */
  async function renderDocument(preserved = {}) {
    dom.pages.innerHTML = '';
    state.pages = {};
    state.blocks = [];

    for (let number = 1; number <= state.pdf.numPages; number++) {
      showStatus(`Page ${number}/${state.pdf.numPages}…`);
      await renderPage(number, preserved);
    }

    dom.zoomLevel.textContent = `${Math.round((state.scale / BASE_SCALE) * 100)} %`;
    renderParagraphList();
  }

  async function renderPage(pageNumber, preserved) {
    const page = await state.pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale: state.scale });
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);

    const container = document.createElement('div');
    container.className = 'page';
    container.style.width = `${viewport.width}px`;
    container.style.height = `${viewport.height}px`;

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * pixelRatio);
    canvas.height = Math.floor(viewport.height * pixelRatio);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    await page.render({
      canvasContext: context,
      viewport,
      transform: pixelRatio !== 1 ? [pixelRatio, 0, 0, pixelRatio, 0, 0] : null,
    }).promise;

    const overlay = document.createElement('div');
    overlay.className = 'page-overlay';

    const warning = document.createElement('div');
    warning.className = 'page-warning';
    warning.textContent = 'Le texte dépasse en bas de cette page : raccourcis ou décoche « Décaler ».';

    container.append(canvas, overlay, warning);
    dom.pages.append(container);

    // Lignes de texte, avec leur style et leurs couleurs
    const textContent = await page.getTextContent();
    const lines = extractLines(textContent);
    for (const line of lines) {
      Object.assign(line, detectFontStyle(page, textContent, line.fontId));
      sampleColors(line, viewport, context, pixelRatio);
    }

    // Paragraphes
    const [left, bottom, right] = page.view;
    const geometry = {
      left,
      right,
      center: (left + right) / 2,
      marginLeft: lines.length ? Math.min(...lines.map((line) => line.x)) : left + 40,
      columnRight: lines.length ? Math.max(...lines.map((line) => line.x + line.width)) : right - 40,
    };

    const pageState = { number: pageNumber, viewport, container, overlay, warning, bottom, blocks: [] };
    state.pages[pageNumber] = pageState;

    groupIntoParagraphs(lines).forEach((group, index) => {
      const block = buildBlock(group, `${pageNumber}-${index + 1}`, pageNumber, geometry);
      if (preserved[block.id]) Object.assign(block, preserved[block.id]);
      pageState.blocks.push(block);
      state.blocks.push(block);
    });

    drawPage(pageNumber);
  }

  // ==========================================================================
  // Analyse du texte : morceaux → lignes → paragraphes
  // ==========================================================================

  /** Regroupe les morceaux de texte horizontaux de pdf.js en lignes. */
  function extractLines(textContent) {
    const items = textContent.items
      .filter((item) => item.str && item.str.trim())
      .map((item) => {
        const [a, b, c, d, e, f] = item.transform;
        return {
          text: item.str,
          x: e,
          y: f,
          width: item.width,
          size: Math.hypot(c, d) || Math.hypot(a, b) || 10,
          fontId: item.fontName,
          horizontal: Math.abs(b) < 0.01 * Math.abs(a) && a > 0,
        };
      })
      .filter((item) => item.horizontal);

    // Même ligne de base (à une demi-hauteur de caractère près)
    const rows = [];
    for (const item of items) {
      let row = rows.find((r) => Math.abs(r.y - item.y) < Math.max(r.size, item.size) * 0.45);
      if (!row) {
        row = { y: item.y, size: item.size, items: [] };
        rows.push(row);
      }
      row.items.push(item);
    }

    // Dans une rangée, un grand espace sépare deux lignes distinctes (ex. deux colonnes)
    const lines = [];
    for (const row of rows) {
      row.items.sort((p, q) => p.x - q.x);
      let line = null;

      const flush = () => {
        line.text = line.text.trim();
        if (line.text) lines.push(line);
        line = null;
      };

      for (const item of row.items) {
        if (line && item.x - (line.x + line.width) > Math.max(line.size, item.size) * 1.6) flush();

        if (!line) {
          line = { x: item.x, y: item.y, width: 0, size: item.size, fontId: item.fontId, text: '' };
        } else {
          const gap = item.x - (line.x + line.width);
          if (gap > line.size * 0.12 && !/\s$/.test(line.text) && !/^\s/.test(item.text)) line.text += ' ';
        }

        line.text += item.text;
        line.width = Math.max(line.width, item.x + item.width - line.x);
        if (item.size > line.size + 0.01) {
          line.size = item.size;
          line.y = item.y;
          line.fontId = item.fontId;
        }
      }
      if (line) flush();
    }
    return lines;
  }

  /** Déduit la famille, le gras et l'italique à partir du nom de la police intégrée. */
  function detectFontStyle(page, textContent, fontId) {
    const style = textContent.styles[fontId] || {};
    let fontName = '';
    try {
      if (page.commonObjs.has(fontId)) fontName = page.commonObjs.get(fontId).name || '';
    } catch {
      // Police pas encore chargée : on garde les valeurs par défaut.
    }

    const description = `${fontName} ${style.fontFamily || ''}`.toLowerCase();
    const name = fontName.toLowerCase();

    let family = 0;
    if (/courier|mono|consol/.test(description)) {
      family = 2;
    } else if (/times|garamond|georgia|cambria|minion|book|serif/.test(description) && !/sans/.test(description)) {
      family = 1;
    }

    return {
      family,
      bold: /bold|black|heavy|semibold|demi/.test(name),
      italic: /italic|oblique/.test(name),
    };
  }

  /** Lit sur le rendu de la page la couleur du fond et celle du texte d'une ligne. */
  function sampleColors(line, viewport, context, pixelRatio) {
    const rect = viewport.convertToViewportRectangle([
      line.x, line.y - 0.25 * line.size,
      line.x + line.width, line.y + 0.92 * line.size,
    ]);
    const left = Math.min(rect[0], rect[2]);
    const top = Math.min(rect[1], rect[3]);
    const right = Math.max(rect[0], rect[2]);
    const bottom = Math.max(rect[1], rect[3]);

    try {
      const x = Math.max(0, Math.floor(left * pixelRatio));
      const y = Math.max(0, Math.floor(top * pixelRatio));
      const width = Math.max(1, Math.min(context.canvas.width - x, Math.ceil((right - left) * pixelRatio)));
      const height = Math.max(1, Math.min(context.canvas.height - y, Math.ceil((bottom - top) * pixelRatio)));
      const pixels = context.getImageData(x, y, width, height).data;

      const rgbAt = (i) => [pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2]];
      const luminance = (i) => pixels[i * 4] * 0.3 + pixels[i * 4 + 1] * 0.59 + pixels[i * 4 + 2] * 0.11;

      // Fond : un pixel clair typique du bord de la zone
      const edge = [];
      for (let i = 0; i < width; i++) edge.push(i, (height - 1) * width + i);
      for (let j = 0; j < height; j++) edge.push(j * width, j * width + width - 1);
      edge.sort((p, q) => luminance(p) - luminance(q));
      line.background = rgbAt(edge[Math.floor(edge.length * 0.75)]);

      // Texte : le pixel le plus éloigné de la couleur du fond
      const [bgR, bgG, bgB] = line.background;
      let maxDistance = 0;
      let textPixel = 0;
      for (let i = 0; i < width * height; i += 2) {
        const distance =
          Math.abs(pixels[i * 4] - bgR) + Math.abs(pixels[i * 4 + 1] - bgG) + Math.abs(pixels[i * 4 + 2] - bgB);
        if (distance > maxDistance) {
          maxDistance = distance;
          textPixel = i;
        }
      }
      line.color = maxDistance > 60 ? rgbAt(textPixel) : [0, 0, 0];
    } catch {
      line.background = [255, 255, 255];
      line.color = [0, 0, 0];
    }
  }

  /** Regroupe les lignes consécutives de même style en paragraphes. */
  function groupIntoParagraphs(lines) {
    const sorted = [...lines].sort((p, q) => q.y - p.y || p.x - q.x);
    const groups = [];

    for (const line of sorted) {
      const group = groups.find((candidate) => continuesParagraph(candidate, line));
      if (group) {
        if (group.lines.length === 1) group.leading = group.lines[0].y - line.y;
        group.lines.push(line);
      } else {
        groups.push({ lines: [line], leading: line.size * 1.2 });
      }
    }
    return groups;
  }

  function continuesParagraph(group, line) {
    const last = group.lines[group.lines.length - 1];
    const size = last.size;

    const sameStyle = Math.abs(line.size - size) <= size * 0.12 && line.bold === last.bold && line.family === last.family;
    if (!sameStyle) return false;

    const gap = last.y - line.y;
    if (gap < size * 0.9 || gap > size * 1.75) return false;
    if (group.lines.length > 1 && Math.abs(gap - group.leading) > group.leading * 0.2) return false;

    const reference = group.lines[group.lines.length > 1 ? 1 : 0];
    const alignedLeft = Math.abs(line.x - reference.x) < size * 0.8;
    const afterIndent = group.lines.length === 1 && last.x - line.x > size * 0.8 && last.x - line.x < size * 4;
    const centered =
      Math.abs(line.x + line.width / 2 - (last.x + last.width / 2)) < size &&
      line.x < last.x + last.width &&
      last.x < line.x + line.width;

    return alignedLeft || afterIndent || centered;
  }

  /** Crée un paragraphe modifiable : position, alignement, largeur disponible, texte d'origine. */
  function buildBlock(group, id, pageNumber, geometry) {
    const { lines, leading } = group;
    const count = lines.length;
    const first = lines[0];
    const size = first.size;

    const lefts = lines.map((line) => line.x);
    const rights = lines.map((line) => line.x + line.width);
    const bodyLefts = count > 1 ? lefts.slice(1) : lefts;

    const block = {
      id,
      page: pageNumber,
      lines,
      size,
      originalSize: size,
      originalLeading: leading,
      family: first.family,
      bold: first.bold,
      italic: first.italic,
      color: first.color.slice(),
      background: first.background,
      left: Math.min(...bodyLefts),
      right: Math.max(...rights),
      centerX: lines.reduce((sum, line) => sum + line.x + line.width / 2, 0) / count,
      top: first.y + 0.95 * size,
      bottom: lines[count - 1].y - 0.3 * size,
      align: 'left',
      indent: 0,
    };

    // Alinéa de première ligne
    if (count > 1 && first.x - block.left > size * 0.8) block.indent = first.x - block.left;

    // Alignement
    if (count > 1 && spread(block.indent ? bodyLefts : [...bodyLefts, first.x]) > size * 0.8) {
      block.align = spread(rights) < size * 0.8 ? 'right' : 'center';
    } else if (count > 2 && spread(rights.slice(0, -1)) < size * 0.5) {
      block.align = 'justify';
    }
    const isCenteredTitle =
      count === 1 &&
      Math.abs(first.x + first.width / 2 - geometry.center) < size * 1.5 &&
      first.x - geometry.marginLeft > size * 3;
    if (isCenteredTitle) block.align = 'center';

    // Largeur disponible pour le retour à la ligne
    const columnLimit = Math.min(geometry.columnRight, geometry.right - 36);
    if (count > 1) {
      block.maxWidth = block.right - block.left;
    } else if (block.align === 'center') {
      block.maxWidth = Math.max(first.width, geometry.right - geometry.left - 2 * (geometry.marginLeft - geometry.left));
    } else {
      block.maxWidth = Math.max(first.width, columnLimit - first.x);
    }

    const text = reconstructText(block);
    // Lignes courtes séparées par de vrais retours : on autorise toute la largeur de la colonne
    if (count > 1 && text.split('\n').length === count && block.align === 'left') {
      block.maxWidth = Math.max(block.maxWidth, columnLimit - block.left);
    }

    block.text = text;
    block.originalText = text;
    block.originalStyleKey = styleKey(block);
    block.originalStyle = {
      family: block.family,
      bold: block.bold,
      italic: block.italic,
      size: block.size,
      color: block.color.slice(),
    };
    return block;
  }

  /**
   * Recolle les lignes d'un paragraphe.
   * Si le premier mot de la ligne suivante aurait tenu sur la ligne précédente,
   * c'était un vrai retour à la ligne ; sinon c'était un retour automatique.
   */
  function reconstructText(block) {
    const key = fontKey(block);
    const { lines, size } = block;
    let text = lines[0].text;

    for (let i = 1; i < lines.length; i++) {
      const previous = lines[i - 1];
      const current = lines[i];
      const firstWord = current.text.split(' ')[0];

      // Rapport entre la largeur réelle et la largeur mesurée avec la police standard
      const ratio = previous.width / Math.max(1, textWidth(sanitizeText(previous.text, key), key, previous.size));
      const nextWordWidth = ratio * textWidth(' ' + sanitizeText(firstWord, key), key, previous.size);
      const nextWordFits = previous.x + previous.width + nextWordWidth <= block.right + size * 0.3;

      if (nextWordFits) {
        text += '\n' + current.text;
      } else if (/[a-zà-ÿ]-$/i.test(previous.text) && /^[a-zà-ÿ]/.test(current.text)) {
        text = text.slice(0, -1) + current.text; // mot coupé par un trait d'union
      } else {
        text += ' ' + current.text;
      }
    }
    return text;
  }

  // ==========================================================================
  // Mise en page (même calcul pour l'aperçu et pour l'export)
  // ==========================================================================

  /** Découpe le texte du paragraphe en lignes qui tiennent dans sa largeur. */
  function wrapLines(block) {
    if (!block.text.trim()) return [];

    const { size } = block;
    const key = fontKey(block);
    const spaceWidth = textWidth(' ', key, size);
    const result = [];

    for (const paragraph of block.text.split('\n')) {
      const words = sanitizeText(paragraph, key).split(/ +/).filter(Boolean);
      if (!words.length) {
        result.push({ text: '', width: 0, last: true });
        continue;
      }

      let current = '';
      let currentWidth = 0;
      for (const word of words) {
        const wordWidth = textWidth(word, key, size);
        const available = block.maxWidth - (result.length === 0 ? block.indent : 0) + 0.01;

        if (!current) {
          current = word;
          currentWidth = wordWidth;
        } else if (currentWidth + spaceWidth + wordWidth > available) {
          result.push({ text: current, width: currentWidth, last: false });
          current = word;
          currentWidth = wordWidth;
        } else {
          current += ' ' + word;
          currentWidth += spaceWidth + wordWidth;
        }
      }
      result.push({ text: current, width: currentWidth, last: true });
    }
    return result;
  }

  /** Décalage vertical hérité du paragraphe situé juste au-dessus (s'il a gagné ou perdu des lignes). */
  function offsetFromAbove(block, orderedBlocks) {
    let nearest = null;
    for (const above of orderedBlocks) {
      if (above === block) break;
      const touches = above.bottom >= block.top - block.size * 0.25;
      const overlaps = above.left < block.left + block.maxWidth && block.left < above.left + above.maxWidth;
      if (touches && overlaps && (!nearest || above.bottom < nearest.bottom)) nearest = above;
    }
    return nearest ? nearest.offset + nearest.heightDelta : 0;
  }

  /**
   * Calcule ce qu'il faut dessiner sur une page :
   *   - covers : rectangles qui masquent l'ancien texte ;
   *   - runs   : lignes de texte à écrire ;
   *   - overflow : vrai si du texte sort en bas de la page.
   * Met aussi à jour la position (offset) et la zone cliquable (bounds) de chaque paragraphe.
   */
  function layoutPage(pageNumber) {
    const page = state.pages[pageNumber];
    const ordered = [...page.blocks].sort((p, q) => q.top - p.top);
    const shift = dom.shiftBelow.checked;
    const covers = [];
    const runs = [];
    let overflow = false;

    for (const block of ordered) {
      const modified = isModified(block);
      const wrapped = modified ? wrapLines(block) : null;
      const leading = lineHeight(block);
      const key = fontKey(block);
      const custom = isCustomFont(block.family);
      const { size } = block;

      block.offset = shift ? offsetFromAbove(block, ordered) : 0;
      block.heightDelta = modified && shift ? wrapped.length * leading - block.lines.length * block.originalLeading : 0;
      const firstBaseline = block.lines[0].y - block.offset;

      if (modified || Math.abs(block.offset) > 0.01) {
        for (const line of block.lines) {
          covers.push({
            x: line.x - 1.5,
            y: line.y - 0.3 * line.size,
            width: line.width + 3,
            height: line.size * 1.27,
            color: block.background,
          });
        }

        const style = {
          fontKey: key,
          family: block.family,
          bold: !custom && block.bold,
          italic: !custom && block.italic,
          color: block.color,
        };

        if (modified) {
          wrapped.forEach((line, index) => {
            if (!line.text) return;
            let x = block.left + (index === 0 ? block.indent : 0);
            let justifyWidth = 0;
            if (block.align === 'center') x = block.centerX - line.width / 2;
            else if (block.align === 'right') x = block.right - line.width;
            else if (block.align === 'justify' && !line.last && line.text.includes(' ')) justifyWidth = block.right - x;
            runs.push({ ...style, x, y: firstBaseline - index * leading, text: line.text, size, justifyWidth });
          });
        } else {
          // Paragraphe intact mais déplacé : on recopie ses lignes telles quelles
          for (const line of block.lines) {
            runs.push({
              ...style,
              x: line.x,
              y: line.y - block.offset,
              text: sanitizeText(line.text, key),
              size: line.size,
              justifyWidth: 0,
            });
          }
        }
      }

      const lineCount = modified ? Math.max(wrapped.length, 1) : block.lines.length;
      const step = modified ? leading : block.originalLeading;
      const width = modified
        ? Math.max(block.right - block.left, ...wrapped.map((line) => line.width))
        : block.right - block.left;

      block.bounds = {
        x: block.align === 'center' ? block.centerX - width / 2 - 2 : Math.min(block.left, block.lines[0].x) - 2,
        y: firstBaseline - (lineCount - 1) * step - 0.3 * size,
        width: width + 4,
        height: (lineCount - 1) * step + 1.25 * size,
      };

      if (runs.some((run) => run.y < page.bottom + 6)) overflow = true;
    }

    return { covers, runs, overflow };
  }

  // ==========================================================================
  // Rendu de l'aperçu
  // ==========================================================================

  function toViewportRect(viewport, x, y, width, height) {
    const r = viewport.convertToViewportRectangle([x, y, x + width, y + height]);
    return {
      left: Math.min(r[0], r[2]),
      top: Math.min(r[1], r[3]),
      width: Math.abs(r[2] - r[0]),
      height: Math.abs(r[3] - r[1]),
    };
  }

  const positionStyle = (r) => `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;

  function drawPage(pageNumber) {
    const page = state.pages[pageNumber];
    const { viewport } = page;
    const { covers, runs, overflow } = layoutPage(pageNumber);
    const html = [];

    for (const cover of covers) {
      const rect = toViewportRect(viewport, cover.x, cover.y, cover.width, cover.height);
      html.push(`<div class="cover" style="${positionStyle(rect)};background:${toCssColor(cover.color)}"></div>`);
    }

    for (const run of runs) {
      const [x, y] = viewport.convertToViewportPoint(run.x, run.y);
      const fontSize = run.size * state.scale;
      const justify = run.justifyWidth
        ? `width:${run.justifyWidth * state.scale}px;text-align:justify;text-align-last:justify;white-space:normal;`
        : '';
      const style = [
        `left:${x}px`,
        `top:${y - fontSize * 0.85}px`,
        `font-size:${fontSize}px`,
        `font-family:${fontCss(run.family)}`,
        `font-weight:${run.bold ? 700 : 400}`,
        `font-style:${run.italic ? 'italic' : 'normal'}`,
        `color:${toCssColor(run.color)}`,
      ].join(';');
      html.push(`<div class="text-run" style="${style};${justify}">${escapeHtml(run.text)}</div>`);
    }

    for (const block of page.blocks) {
      const { x, y, width, height } = block.bounds;
      const rect = toViewportRect(viewport, x, y, width, height);
      const modifiedClass = isModified(block) ? ' is-modified' : '';
      html.push(
        `<div class="text-block${modifiedClass}" data-id="${block.id}" title="Cliquer pour modifier" style="${positionStyle(rect)}"></div>`,
      );
    }

    page.overlay.innerHTML = html.join('');
    page.warning.classList.toggle('is-visible', overflow);
  }

  const redrawAllPages = () => Object.keys(state.pages).forEach((number) => drawPage(Number(number)));

  /** Redessine la page du paragraphe et met à jour la liste. */
  function refreshBlock(block) {
    drawPage(block.page);
    updateParagraphRow(block);
    updateCounter();
  }

  // ==========================================================================
  // Édition directement sur la page
  // ==========================================================================

  function placeCaretAtEnd(element) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function openInlineEditor(block) {
    const page = state.pages[block.page];
    const { viewport } = page;
    const fontSize = block.size * state.scale;
    const lineHeightPx = lineHeight(block) * state.scale;
    const widthPx = Math.max(block.maxWidth, block.right - block.left) * state.scale;
    const custom = isCustomFont(block.family);

    const [x, y] = viewport.convertToViewportPoint(block.left, block.lines[0].y - block.offset);
    let leftPx = x;
    if (block.align === 'center') leftPx = viewport.convertToViewportPoint(block.centerX, 0)[0] - widthPx / 2;
    else if (block.align === 'right') leftPx = viewport.convertToViewportPoint(block.right, 0)[0] - widthPx;

    const editor = document.createElement('div');
    editor.className = 'inline-editor';
    Object.assign(editor.style, {
      left: `${leftPx}px`,
      top: `${y - fontSize * 0.85 - (lineHeightPx - fontSize) / 2}px`,
      width: `${widthPx + 2}px`,
      fontSize: `${fontSize}px`,
      lineHeight: `${lineHeightPx}px`,
      fontFamily: fontCss(block.family),
      fontWeight: block.bold && !custom ? 700 : 400,
      fontStyle: block.italic && !custom ? 'italic' : 'normal',
      background: toCssColor(block.background),
      color: toCssColor(block.color),
      textAlign: block.align,
      textIndent: `${block.indent * state.scale}px`,
    });
    editor.textContent = block.text;

    try {
      editor.contentEditable = 'plaintext-only';
    } catch {
      // Navigateur sans « plaintext-only »
    }
    if (editor.contentEditable !== 'plaintext-only') editor.contentEditable = 'true';

    page.container.append(editor);
    editor.focus();
    placeCaretAtEnd(editor);
    rowFor(block)?.scrollIntoView({ block: 'nearest' });

    const textBefore = block.text;
    const readText = () => editor.innerText.replace(/\n$/, '');
    let closed = false;

    const close = (cancel) => {
      if (closed) return;
      closed = true;
      block.text = cancel ? textBefore : readText();
      editor.remove();
      refreshBlock(block);
      applyFilter();
    };

    editor.addEventListener('input', () => {
      block.text = readText();
      refreshBlock(block);
    });
    editor.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        close(false);
      }
    });
    editor.addEventListener('blur', () => close(false));
  }

  // ==========================================================================
  // Liste des paragraphes
  // ==========================================================================

  function paragraphRowHtml(block, index) {
    return `
      <div class="paragraph" data-id="${block.id}">
        <div class="paragraph__number">${index + 1}</div>
        <textarea class="paragraph__text" rows="1" aria-label="Paragraphe ${index + 1}">${escapeHtml(block.text)}</textarea>
        <div class="paragraph__original"></div>
        <div class="paragraph__style">
          <select class="field font-select" data-style="family" aria-label="Police">${fontOptionsHtml()}</select>
          <input type="number" class="field" data-style="size" min="${MIN_FONT_SIZE}" max="${MAX_FONT_SIZE}" step="0.5" aria-label="Taille">
          <button type="button" class="button" data-style="bold" aria-label="Gras"><b>G</b></button>
          <button type="button" class="button" data-style="italic" aria-label="Italique"><i>I</i></button>
          <input type="color" data-style="color" aria-label="Couleur du texte">
        </div>
        <div class="paragraph__actions">
          <button type="button" class="button" data-action="show">Voir</button>
          <button type="button" class="button" data-action="clear">Effacer</button>
          <button type="button" class="button" data-action="reset">Rétablir</button>
        </div>
      </div>`;
  }

  function renderParagraphList() {
    if (!state.blocks.length) {
      dom.list.innerHTML =
        '<p class="paragraph-list__empty">Aucun texte modifiable dans ce PDF. S\'il est scanné, il faut d\'abord un OCR.</p>';
      updateCounter();
      return;
    }

    let currentPage = 0;
    const html = state.blocks.map((block, index) => {
      let heading = '';
      if (block.page !== currentPage) {
        currentPage = block.page;
        heading = `<div class="paragraph-list__page">Page ${block.page}</div>`;
      }
      return heading + paragraphRowHtml(block, index);
    });

    dom.list.innerHTML = html.join('');
    state.blocks.forEach(updateParagraphRow);
    applyFilter();
    updateCounter();
  }

  function updateParagraphRow(block) {
    const row = rowFor(block);
    if (!row) return;

    const textarea = row.querySelector('.paragraph__text');
    if (document.activeElement !== textarea) textarea.value = block.text;

    const modified = isModified(block);
    row.classList.toggle('is-modified', modified);
    row.querySelector('.paragraph__original').textContent = block.text !== block.originalText ? block.originalText : '';

    const control = (name) => row.querySelector(`[data-style="${name}"]`);
    control('family').value = String(block.family);

    const sizeInput = control('size');
    if (document.activeElement !== sizeInput) sizeInput.value = Math.round(block.size * 10) / 10;

    for (const name of ['bold', 'italic']) {
      control(name).setAttribute('aria-pressed', String(Boolean(block[name])));
      control(name).disabled = isCustomFont(block.family); // une police importée n'a qu'une variante
    }

    control('color').value = toHexColor(block.color);
    row.querySelector('[data-action="reset"]').hidden = !modified;
  }

  function updateCounter() {
    const total = state.blocks.length;
    const modified = state.blocks.filter(isModified).length;
    dom.counter.innerHTML = total ? `${total} · <b>${modified}</b> modifié${modified > 1 ? 's' : ''}` : '';
  }

  function applyFilter() {
    const query = dom.search.value.trim().toLowerCase();
    const onlyModified = dom.onlyModified.checked;

    for (const block of state.blocks) {
      const row = rowFor(block);
      if (!row) continue;
      const matches = !query || `${block.text} ${block.originalText}`.toLowerCase().includes(query);
      row.hidden = !matches || (onlyModified && !isModified(block));
    }
  }

  /** Fait défiler jusqu'au paragraphe sur la page et le met brièvement en évidence. */
  function highlightBlock(block) {
    const element = state.pages[block.page].overlay.querySelector(`[data-id="${block.id}"]`);
    if (!element) return;
    element.scrollIntoView({ block: 'center', behavior: 'smooth' });
    element.classList.remove('is-flashing');
    void element.offsetWidth; // relance l'animation
    element.classList.add('is-flashing');
  }

  function setBlockStyle(block, name, value) {
    if (name === 'family') {
      if (value === IMPORT_FONT_VALUE) {
        state.pendingFontTargets = [block];
        dom.fontInput.click();
        updateParagraphRow(block);
        return;
      }
      block.family = parseFamily(value);
    } else if (name === 'size') {
      const size = parseFloat(value);
      if (!(size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE)) return;
      block.size = size;
    } else if (name === 'color') {
      block.color = fromHexColor(value);
    }
    refreshBlock(block);
  }

  // ==========================================================================
  // Zoom
  // ==========================================================================

  async function zoom(factor) {
    if (!state.pdf) return;

    const preserved = {};
    for (const block of state.blocks) {
      if (!isModified(block)) continue;
      const { text, family, bold, italic, size, color } = block;
      preserved[block.id] = { text, family, bold, italic, size, color };
    }

    const scrollRatio = dom.viewer.scrollTop / dom.viewer.scrollHeight;
    state.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, state.scale * factor));
    await renderDocument(preserved);
    dom.viewer.scrollTop = scrollRatio * dom.viewer.scrollHeight;
    showStatus('', 1);
  }

  // ==========================================================================
  // Export
  // ==========================================================================

  async function buildPdf() {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const pdfDocument = await PDFDocument.load(state.pdfBytes.slice(), { ignoreEncryption: true });
    if (state.customFonts.length) pdfDocument.registerFontkit(fontkit);

    const pdfPages = pdfDocument.getPages();
    const toRgb = ([r, g, b]) => rgb(r / 255, g / 255, b / 255);

    const embeddedFonts = {};
    const getFont = async (key) => {
      if (!embeddedFonts[key]) {
        const custom = state.customFonts.find((font) => font.key === key);
        embeddedFonts[key] = custom
          ? await pdfDocument.embedFont(custom.data.slice(), { subset: false })
          : await pdfDocument.embedFont(StandardFonts[key]);
      }
      return embeddedFonts[key];
    };

    const overflowPages = [];
    for (const pageNumber of Object.keys(state.pages).map(Number)) {
      const { covers, runs, overflow } = layoutPage(pageNumber);
      const page = pdfPages[pageNumber - 1];
      if (overflow) overflowPages.push(pageNumber);

      for (const cover of covers) {
        page.drawRectangle({ x: cover.x, y: cover.y, width: cover.width, height: cover.height, color: toRgb(cover.color) });
      }

      for (const run of runs) {
        const font = await getFont(run.fontKey);
        const options = { y: run.y, size: run.size, font, color: toRgb(run.color) };

        if (!run.justifyWidth) {
          page.drawText(run.text, { ...options, x: run.x });
          continue;
        }

        // Texte justifié : on répartit l'espace restant entre les mots
        const words = run.text.split(' ');
        const wordsWidth = words.reduce((sum, word) => sum + font.widthOfTextAtSize(word, run.size), 0);
        const gap = (run.justifyWidth - wordsWidth) / (words.length - 1);
        let x = run.x;
        for (const word of words) {
          page.drawText(word, { ...options, x });
          x += font.widthOfTextAtSize(word, run.size) + gap;
        }
      }
    }

    return { bytes: await pdfDocument.save(), overflowPages };
  }

  async function savePdf() {
    if (!state.pdfBytes) return;
    dom.saveButton.disabled = true;
    showStatus('Création du PDF…');

    try {
      const { bytes, overflowPages } = await buildPdf();
      const name = state.fileName.replace(/\.pdf$/i, '') + '_modifie.pdf';
      downloadFile(new Blob([bytes], { type: 'application/pdf' }), name);

      const warning = overflowPages.length
        ? ` — attention, ça dépasse en bas de la page ${overflowPages.join(', ')}`
        : '';
      showStatus(`PDF enregistré : ${name}${warning}`, 4500);
    } catch (error) {
      showStatus(`Erreur : ${error.message || error}`, 6000);
    }

    dom.saveButton.disabled = false;
  }

  // ==========================================================================
  // Document d'exemple
  // ==========================================================================

  async function createSamplePdf() {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const pdfDocument = await PDFDocument.create();
    const page = pdfDocument.addPage([595, 842]); // A4
    const regular = await pdfDocument.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDocument.embedFont(StandardFonts.HelveticaBold);
    const ink = rgb(0.1, 0.1, 0.12);
    const body = { size: 12, font: regular, color: ink, lineHeight: 16, maxWidth: 495 };
    const heading = { size: 14, font: bold, color: ink };

    page.drawRectangle({ x: 0, y: 762, width: 595, height: 80, color: rgb(0.09, 0.1, 0.12) });
    page.drawText('ATTESTATION DE STAGE', { x: 50, y: 793, size: 22, font: bold, color: rgb(1, 1, 1) });
    page.drawText("Document d'exemple — ouvre ton propre PDF avec le bouton en haut.", {
      x: 50, y: 720, size: 10, font: regular, color: rgb(0.45, 0.45, 0.5),
    });
    page.drawText(
      'Nom : Jean Dupont\nEntreprise : Société Exemple SAS\nPériode : du 1er septembre au 31 décembre 2026',
      { ...body, x: 50, y: 680 },
    );
    page.drawText('Missions réalisées', { ...heading, x: 50, y: 610 });
    page.drawText(
      "Le stagiaire a conçu une plateforme interne de suivi des modèles de langage, avec un tableau de bord des coûts et des performances. Il a travaillé en autonomie, en lien avec l'équipe produit, et a présenté ses résultats lors de la revue de fin de projet.",
      { ...body, x: 50, y: 588 },
    );
    page.drawText('Appréciation', { ...heading, x: 50, y: 500 });
    page.drawText("Travail sérieux, rigoureux et bien documenté. Très bonne intégration dans l'équipe.", {
      ...body, x: 50, y: 478,
    });
    page.drawText('Fait à Vélizy-Villacoublay, le 2 décembre 2026.', { ...body, x: 50, y: 420 });
    page.drawText('Signature du responsable', { x: 350, y: 370, size: 11, font: regular, color: ink });
    page.drawLine({ start: { x: 350, y: 320 }, end: { x: 545, y: 320 }, thickness: 0.8, color: rgb(0.6, 0.6, 0.65) });

    return pdfDocument.save();
  }

  // ==========================================================================
  // Événements
  // ==========================================================================

  async function openFile(file) {
    openPdf(new Uint8Array(await file.arrayBuffer()), file.name);
  }

  function bindEvents() {
    // Ouverture d'un fichier
    dom.fileInput.addEventListener('change', (event) => {
      const [file] = event.target.files;
      if (file) openFile(file);
      event.target.value = '';
    });

    // Glisser-déposer
    let dragDepth = 0;
    window.addEventListener('dragenter', (event) => {
      event.preventDefault();
      dragDepth++;
      document.body.classList.add('is-dragging');
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) document.body.classList.remove('is-dragging');
    });
    window.addEventListener('dragover', (event) => event.preventDefault());
    window.addEventListener('drop', (event) => {
      event.preventDefault();
      dragDepth = 0;
      document.body.classList.remove('is-dragging');
      const file = [...event.dataTransfer.files].find((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
      if (file) openFile(file);
      else showStatus('Dépose un fichier .pdf', 2500);
    });

    // Barre d'outils
    dom.shiftBelow.addEventListener('change', redrawAllPages);
    dom.zoomIn.addEventListener('click', () => zoom(ZOOM_STEP));
    dom.zoomOut.addEventListener('click', () => zoom(1 / ZOOM_STEP));
    dom.saveButton.addEventListener('click', savePdf);
    window.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        savePdf();
      }
    });

    // Clic sur un paragraphe de la page
    dom.pages.addEventListener('click', (event) => {
      const element = event.target.closest('.text-block');
      if (element) openInlineEditor(findBlock(element.dataset.id));
    });

    // Recherche et filtre
    dom.search.addEventListener('input', applyFilter);
    dom.onlyModified.addEventListener('change', applyFilter);

    // Polices
    dom.importFont.addEventListener('click', () => {
      state.pendingFontTargets = null;
      dom.fontInput.click();
    });

    dom.fontInput.addEventListener('change', async (event) => {
      const [file] = event.target.files;
      event.target.value = '';
      const targets = state.pendingFontTargets;
      state.pendingFontTargets = null;
      if (!file) return;

      const key = await importFont(file);
      if (!key || !targets) return;
      targets.forEach((block) => {
        block.family = key;
      });
      redrawAllPages();
      targets.forEach(updateParagraphRow);
      updateCounter();
    });

    dom.globalFont.addEventListener('change', (event) => {
      const { value } = event.target;
      if (!value) return;

      if (value === IMPORT_FONT_VALUE) {
        state.pendingFontTargets = [...state.blocks];
        dom.fontInput.click();
      } else {
        state.blocks.forEach((block) => {
          block.family = parseFamily(value);
        });
        redrawAllPages();
        state.blocks.forEach(updateParagraphRow);
        updateCounter();
        showStatus('Police appliquée à tout le document', 2500);
      }
      event.target.value = '';
    });

    dom.resetAll.addEventListener('click', () => {
      state.blocks.forEach((block) => {
        resetBlock(block);
        updateParagraphRow(block);
      });
      redrawAllPages();
      updateCounter();
      applyFilter();
    });

    // Liste des paragraphes
    dom.list.addEventListener('input', (event) => {
      const row = event.target.closest('.paragraph');
      if (!row) return;
      const block = findBlock(row.dataset.id);
      const styleName = event.target.dataset.style;

      if (!styleName) {
        block.text = event.target.value;
        refreshBlock(block);
      } else if (styleName !== 'family') {
        setBlockStyle(block, styleName, event.target.value);
      }
    });

    dom.list.addEventListener('change', (event) => {
      if (event.target.dataset.style !== 'family') return;
      const block = findBlock(event.target.closest('.paragraph').dataset.id);
      setBlockStyle(block, 'family', event.target.value);
    });

    dom.list.addEventListener('focusin', (event) => {
      if (event.target.classList.contains('paragraph__text')) {
        highlightBlock(findBlock(event.target.closest('.paragraph').dataset.id));
      }
    });

    dom.list.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      const block = findBlock(button.closest('.paragraph').dataset.id);
      const { style, action } = button.dataset;

      if (style) {
        block[style] = !block[style]; // gras / italique
      } else if (action === 'show') {
        highlightBlock(block);
        return;
      } else if (action === 'clear') {
        block.text = '';
      } else if (action === 'reset') {
        resetBlock(block);
      }
      refreshBlock(block);
      applyFilter();
    });
  }

  // ==========================================================================
  // Démarrage
  // ==========================================================================

  async function init() {
    if (!window.pdfjsLib || !window.PDFLib || !window.fontkit) {
      dom.fileName.textContent = 'Bibliothèques non chargées';
      showStatus('Impossible de charger pdf.js / pdf-lib : vérifie la connexion Internet.');
      return;
    }

    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    dom.globalFont.insertAdjacentHTML('beforeend', fontOptionsHtml());
    bindEvents();

    try {
      const sample = await createSamplePdf();
      if (!state.pdfBytes) await openPdf(sample, 'exemple.pdf');
    } catch {
      dom.fileName.textContent = 'Aucun fichier';
      showStatus('Ouvre un PDF pour commencer', 3000);
    }
  }

  init();
})();
