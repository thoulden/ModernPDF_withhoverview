const isExtension = typeof chrome !== "undefined"
  && chrome.runtime
  && typeof chrome.runtime.getURL === "function";

// pdf.js UMD exposes either window.pdfjsLib or window['pdfjs-dist/build/pdf']
const pdfjsLib =
  window.pdfjsLib || window["pdfjs-dist/build/pdf"];

if (!pdfjsLib) {
  throw new Error("pdfjsLib not found. Make sure lib/pdf.min.js is loaded before viewer.js");
}

// Use extension URL when in extension; fallback to relative file path when opened directly
pdfjsLib.GlobalWorkerOptions.workerSrc = isExtension
  ? chrome.runtime.getURL("lib/pdf.worker.min.js")
  : "./lib/pdf.worker.min.js";
    let pdfDoc = null, pdfBytes = null, originalPdfBytes = null;
    let pages = [];
    let annotations = {};
    let currentTool = 'select';
    let currentScale = 1;
    const DEFAULT_WIDTH_FRACTION = 0.8;
    let defaultWidthScale = 1;
    const ZOOM_STEPS = [0.25, 0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
    const MIN_SCALE = ZOOM_STEPS[0];
    const MAX_SCALE = ZOOM_STEPS[ZOOM_STEPS.length - 1];
    const PRINT_RESOLUTION = 150;
    const PRINT_UNITS = PRINT_RESOLUTION / 72;
    // Magic numbers moved to top for clarity
    const PIN_SIZE = 28; // Comment pin width/height in pixels
    const PAGE_WINDOW_SPAN = 2; // Nearby pages only; prefer the current page first.
    let defaultPageBox = null;
    const SCROLL_THROTTLE_MS = 90; // Milliseconds to throttle scroll events
    let readerMode = false, readerPrevScale = 1, currentPageIndex = 0;
    let dpr = window.devicePixelRatio || 1;

    let signatureDataUrl = localStorage.getItem('userSignature') || null;
    let nextAnnoId = 1, openCommentTarget = null;
    let userName = localStorage.getItem('userName') || '';
    let queuedTool = null;
    let identityHasInk = !!signatureDataUrl;
    const TOOL_LABELS = {
      select: 'Read mode',
      selectText: 'Select text',
      textOnce: 'Annotate',
      commentOnce: 'Add Comment',
      signatureOnce: 'Signature'
    };

    let resizeTimer = null, selectedAnnoEl = null;
    let isRendering = false, rerenderQueued = false;
    let scrollTimer = null;
    let searchResults = [];
    let currentMatchIndex = -1;
    let lastSearchQuery = '';
    let searchDirty = false;
    const deletedPdfThreads = [];
    let currentPdfFilename = 'annotated.pdf';

    // Purpose: Get DOM element by its ID
    const el = (id) => document.getElementById(id);
    const pagesEl = el('pages'), mainEl = el('main');
    let printContainer = el('printContainer');
    document.addEventListener('DOMContentLoaded', () => {
      // viewer.html adds #printContainer after the script — grab it once DOM is ready
      printContainer = document.getElementById('printContainer');
    });

    // Handle Ctrl/Cmd+P forwarded from the content script
    window.addEventListener('message', (e) => {
      if (e?.data?.type === 'PDF_VIEWER_PRINT' && pdfDoc) {
        prepareForPrint().then(() => {
          document.body.classList.add('print-ready');
          window.print();
        });
      }
    });
    const modeIndicator = el('modeIndicator');
    const annotationLinkService = {
      externalLinkTarget: pdfjsLib?.LinkTarget?.BLANK ?? 0,
      externalLinkRel: 'noopener noreferrer nofollow',
      getDestinationHash(dest) {
        if (typeof dest === 'string') return dest;
        try { return JSON.stringify(dest); } catch (_) { return String(dest); }
      },
      getAnchorUrl(hash) {
        return `#${hash}`;
      },
      setHash() {},
      addLinkAttributes(element, data) {
        if (!element) return;

        // Handle case where pdf.js passes URL string directly instead of object
        if (typeof data === 'string') {
          data = { url: data };
        }

        const service = this;
        if (data?.url) {
          element.href = data.url;
          element.target = '_blank';
          element.rel = this.externalLinkRel;
          element.dataset.pdfExternalUrl = data.url;
          delete element.dataset.pdfDest;
        } else if (data?.dest) {
          element.dataset.pdfDest = JSON.stringify(data.dest);
          element.href = this.getAnchorUrl(this.getDestinationHash(data.dest));
          delete element.dataset.pdfExternalUrl;
        }
        if (!element.dataset.pdfLinkBound) {
          element.dataset.pdfLinkBound = '1';
          element.addEventListener('click', (ev) => {
            const external = element.dataset.pdfExternalUrl;
            const destJson = element.dataset.pdfDest;
            if (external) {
              ev.preventDefault();
              window.open(external, '_blank', 'noopener,noreferrer');
              return;
            }
            if (destJson) {
              ev.preventDefault();
              let destVal = destJson;
              try {
                destVal = JSON.parse(destJson);
              } catch (_) {
                // ignore parse errors, fall back to raw string
              }
              service.navigateTo(destVal);
            }
          });

          bindLinkPreview(element);
        }
      },
      goToDestination(dest) {
        if (!pdfDoc) {
          return;
        }
        (async () => {
          try {
            const explicitDest = await pdfDoc.getDestination(dest);
            if (!explicitDest) {
              return;
            }
            const ref = explicitDest[0];
            const pageIndex = await pdfDoc.getPageIndex(ref);
            goToPageNumber(pageIndex + 1);
          } catch (err) {
            console.warn('Failed to follow destination', err);
          }
        })();
      },
      navigateTo(dest) {
        this.goToDestination(dest);
      }
    };

    // ===========================================
    // Link Hover Preview Feature
    // ===========================================
    const PREVIEW_DELAY_MS = 180;
    const PREVIEW_LEAVE_MS = 180;
    const PREVIEW_EDGE = 12;
    const PREVIEW_GAP = 8;
    const PREVIEW_MAX_WIDTH = 840;
    const PREVIEW_MAX_SCALE = 1.9;
    const STATEMENT = /^(Proposition|Prop\.?|Theorem|Thm\.?|Lemma|Corollary|Definition|Remark|Example|Claim|Fact|Assumption|Axiom)\s+([A-Z]?\d+(?:\.\d+)*)\b/i;
    const PROOF = /^Proof(?:\s+of\b|\s*[.:]|$)/i;
    const statementTypes = { prop: 'proposition', thm: 'theorem', lem: 'lemma', def: 'definition' };
    const otherReferenceTypes = /^(?:equation|eq|section|sec|subsection|chapter|figure|fig|table|tab|footnote|appendix|cite|citation)\./i;
    const statementType = name => {
      const key = name.toLowerCase().replace(/\.$/, '');
      return statementTypes[key] || key;
    };
    let linkPreviewTooltip;
    let linkPreviewShowTimer;
    let linkPreviewHideTimer;
    let activePreview;
    const previewLines = new WeakMap();

    function ensureLinkPreviewTooltip() {
      if (linkPreviewTooltip) return linkPreviewTooltip;
      linkPreviewTooltip = document.createElement('div');
      linkPreviewTooltip.className = 'link-preview-tooltip';
      linkPreviewTooltip.hidden = true;
      linkPreviewTooltip.addEventListener('mouseenter', () => clearTimeout(linkPreviewHideTimer));
      linkPreviewTooltip.addEventListener('mouseleave', event => {
        if (!activePreview?.element.contains(event.relatedTarget)) schedulePreviewHide();
      });
      document.body.appendChild(linkPreviewTooltip);
      return linkPreviewTooltip;
    }

    function hideLinkPreview() {
      clearTimeout(linkPreviewShowTimer);
      clearTimeout(linkPreviewHideTimer);
      const renderTask = activePreview?.renderTask;
      activePreview = null;
      renderTask?.cancel();
      if (linkPreviewTooltip) {
        linkPreviewTooltip.hidden = true;
        linkPreviewTooltip.replaceChildren();
      }
    }

    function schedulePreviewHide() {
      clearTimeout(linkPreviewHideTimer);
      linkPreviewHideTimer = setTimeout(hideLinkPreview, PREVIEW_LEAVE_MS);
    }

    function positionTooltip(tooltip, linkRect) {
      const below = window.innerHeight - linkRect.bottom - PREVIEW_EDGE - PREVIEW_GAP;
      const above = linkRect.top - PREVIEW_EDGE - PREVIEW_GAP;
      const wanted = Math.min(tooltip.scrollHeight + 2, window.innerHeight * 0.68);
      const useBelow = below >= wanted || below >= above;
      tooltip.style.maxHeight = `${Math.max(0, Math.min(wanted, useBelow ? below : above))}px`;
      const rect = tooltip.getBoundingClientRect();
      tooltip.style.left = `${Math.max(PREVIEW_EDGE, Math.min(linkRect.left, window.innerWidth - rect.width - PREVIEW_EDGE))}px`;
      tooltip.style.top = `${useBelow ? linkRect.bottom + PREVIEW_GAP : linkRect.top - PREVIEW_GAP - rect.height}px`;
    }

    // Use the same viewport coordinate system for the destination, text, and canvas.
    // Reassemble split-font fragments (e.g. “Proposition 1.20.” followed by italics).
    async function readPreviewLines(page, viewport) {
      const content = await page.getTextContent();
      const fragments = [];
      for (const { str, transform, width, fontName, dir } of content.items) {
        if (!str?.trim() || dir === 'ttb' || width <= 0) continue;
        const [a, b, c, d, x, y] = pdfjsLib.Util.transform(viewport.transform, transform);
        if (a <= 0 || Math.abs(b) > Math.abs(a) * 0.1) continue;
        const fontSize = Math.hypot(c, d);
        const style = content.styles[fontName];
        const ascent = Math.min(1.2, Math.max(0.75, style?.ascent ?? 0.85));
        const descent = Math.min(0.4, Math.max(0.22, -(style?.descent ?? -0.22)));
        fragments.push({
          text: str.trim(), x, y, size: fontSize,
          right: x + width * Math.hypot(viewport.transform[0], viewport.transform[1]),
          top: y - fontSize * ascent, bottom: y + fontSize * descent
        });
      }
      fragments.sort((a, b) => a.y - b.y);
      const rows = [];
      for (const fragment of fragments) {
        const row = rows.at(-1);
        if (row && Math.abs(row.y - fragment.y) <= Math.max(1, Math.min(row.size, fragment.size) * 0.32)
            && Math.min(row.size, fragment.size) >= Math.max(row.size, fragment.size) * 0.73) {
          row.fragments.push(fragment);
        } else {
          rows.push({ y: fragment.y, size: fragment.size, fragments: [fragment] });
        }
      }
      return rows.map(row => {
        const parts = row.fragments.sort((a, b) => a.x - b.x);
        let text = '';
        for (let i = 0; i < parts.length; i++) {
          if (i && parts[i].x - parts[i - 1].right > row.size * 0.10) text += ' ';
          text += parts[i].text;
        }
        return {
          text, y: row.y, left: parts[0].x,
          right: Math.max(...parts.map(part => part.right)),
          top: Math.min(...parts.map(part => part.top)),
          bottom: Math.max(...parts.map(part => part.bottom))
        };
      });
    }

    function findStatement(lines, anchor, dest) {
      if (typeof dest === 'string' && otherReferenceTypes.test(dest)) return null;
      const named = typeof dest === 'string' && dest.match(/^([a-z]+)\.([A-Z]?\d+(?:\.\d+)*)$/i);
      const candidates = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.text.match(STATEMENT);
        if (!match) continue;
        // Shared LaTeX counters can name a proposition “thm.1.20”.
        const exact = named && match[2] === named[2]
          && (named[1].toLowerCase() === 'thm' || statementType(match[1]) === statementType(named[1]));
        const distance = anchor ? Math.abs(line.top - anchor.y) : Infinity;
        if (exact || distance <= 25) candidates.push({ i, exact, distance });
      }
      candidates.sort((a, b) => Number(Boolean(b.exact)) - Number(Boolean(a.exact)) || a.distance - b.distance);
      const start = candidates[0]?.i;
      if (start === undefined) return null;

      const heading = lines[start];
      const end = lines.findIndex((line, i) => i > start && Math.abs(line.left - heading.left) <= 42
        && (PROOF.test(line.text) || STATEMENT.test(line.text)));
      let stop = end;
      if (stop < 0) {
        // A short example may finish at a paragraph break or the page footer.
        for (let i = start + 1; i < lines.length && i - start <= 12; i++) {
          const prior = lines[i - 1];
          const next = lines[i];
          if (/[.!?]$/.test(prior.text) && next.top - prior.bottom >= 9) {
            stop = i;
            break;
          }
        }
      }
      if (stop < 0 && lines.length - start <= 12 && /[.!?]$/.test(lines.at(-1).text)) stop = lines.length;
      if (stop < 0) return { heading };
      const body = lines.slice(start, stop);
      // Do not claim an exact crop if another column may share these rows.
      if (body.some(line => line.left < heading.left - 55)) return { heading };
      const bottom = Math.max(...body.map(line => line.bottom));
      const nextTop = lines[stop]?.top ?? Infinity;
      if (bottom >= nextTop) return { heading };
      return {
        heading,
        bounds: {
          left: Math.min(...body.map(line => line.left)) - 12,
          right: Math.max(...body.map(line => line.right)) + 12,
          top: heading.top - 5,
          bottom: Math.min(bottom + 5, nextTop)
        }
      };
    }

    function findDisplayCrop(lines, point, dest, pageWidth) {
      if (typeof dest !== 'string') return null;
      const match = /^(equation|eq|figure|fig)\.(.+)$/i.exec(dest);
      if (!match) return null;
      const equation = /^eq/i.test(match[1]);
      const label = match[2];
      const candidates = lines.map((line, i) => ({ line, i })).filter(({ line }) => equation
        ? line.text.endsWith(`(${label})`)
        : line.text.toLowerCase().startsWith(`figure ${label.toLowerCase()}.`));
      candidates.sort((a, b) => (point ? Math.abs(a.line.y - point.y) - Math.abs(b.line.y - point.y) : 0));
      if (!candidates.length) return null;
      const { line, i } = candidates[0];
      if (equation) {
        // A parenthesized citation in prose is not an equation label at the right margin.
        const rightEdge = Math.max(...lines.map(row => row.right));
        if (line.right < rightEdge - 22) return null;
        let first = i, last = i;
        const displayLine = row => row.left > pageWidth * 0.22;
        while (first > 0 && i - first < 5 && displayLine(lines[first - 1])
          && lines[first].top - lines[first - 1].bottom < 9) first--;
        while (last + 1 < lines.length && last - i < 5 && displayLine(lines[last + 1])
          && lines[last + 1].top - lines[last].bottom < 9) last++;
        const body = lines.slice(first, last + 1);
        return { left: Math.min(...body.map(row => row.left)) - 18,
          right: Math.max(...body.map(row => row.right)) + 12,
          top: Math.max(lines[first - 1]?.bottom ?? 0, body[0].top - 7),
          bottom: Math.min(lines[last + 1]?.top ?? Infinity, body.at(-1).bottom + 7) };
      }
      let last = i;
      while (last + 1 < lines.length && last - i < 4
        && lines[last + 1].top - lines[last].bottom < 7
        && Math.abs(lines[last + 1].left - line.left) < 35) last++;
      // Captions in this style sit below the illustration. A preceding full-width
      // prose line provides a safer upper bound than the caption anchor alone.
      const before = lines.slice(0, i).findLast(row => row.right - row.left > pageWidth * 0.49);
      const top = Math.max(0, line.top - 300, before ? before.bottom + 5 : 0);
      if (line.top - top < 24) return null;
      return { left: pageWidth * 0.12, right: pageWidth * 0.88,
        top, bottom: lines[last].bottom + 7 };
    }

    function trimFigureSides(canvas, scale, cssScale) {
      const ctx = canvas.getContext('2d');
      const { width, height } = canvas;
      const pixels = ctx.getImageData(0, 0, width, height).data;
      let left = width, right = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0, j = y * width * 4; x < width; x++, j += 4) {
          if (pixels[j + 3] > 100 && Math.min(pixels[j], pixels[j + 1], pixels[j + 2]) < 180) {
            left = Math.min(left, x);
            right = Math.max(right, x);
          }
        }
      }
      if (right <= left) return canvas;
      const pad = Math.ceil(12 * scale);
      left = Math.max(0, left - pad);
      right = Math.min(width, right + pad + 1);
      const cropWidth = right - left;
      if (cropWidth >= width - pad) return canvas;
      const cropped = document.createElement('canvas');
      cropped.width = cropWidth;
      cropped.height = height;
      cropped.style.width = `${cropWidth * cssScale / scale}px`;
      cropped.style.height = canvas.style.height;
      cropped.getContext('2d').drawImage(canvas, left, 0, cropWidth, height, 0, 0, cropWidth, height);
      return cropped;
    }

    function destinationPoint(viewport, pageView, dest) {
      const type = dest[1]?.name ?? dest[1];
      const top = type === 'XYZ' ? dest[3] :
        type === 'FitH' || type === 'FitBH' ? dest[2] : type === 'FitR' ? dest[5] : null;
      if (!Number.isFinite(top)) return null;
      const left = (type === 'XYZ' || type === 'FitR') && Number.isFinite(dest[2]) ? dest[2] : pageView[0];
      const [x, y] = viewport.convertToViewportPoint(left, top);
      return { x, y };
    }

    function showPreviewContent(tooltip, request, ...children) {
      if (activePreview !== request || pdfDoc !== request.doc || !request.element.isConnected) return;
      tooltip.replaceChildren(...children);
      tooltip.scrollTop = 0;
      tooltip.style.maxHeight = 'none';
      tooltip.hidden = false;
      positionTooltip(tooltip, request.element.getBoundingClientRect());
    }

    function previewNotice(text, className = 'link-preview-loading') {
      const notice = document.createElement('div');
      notice.className = className;
      notice.textContent = text;
      return notice;
    }

    async function showInternalLinkPreview(dest, request) {
      const tooltip = ensureLinkPreviewTooltip();
      const { doc } = request;
      showPreviewContent(tooltip, request, previewNotice('Loading preview…'));
      try {
        const explicitDest = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
        if (!Array.isArray(explicitDest)) throw new Error('Unknown PDF destination');
        const ref = explicitDest[0];
        const index = Number.isInteger(ref) ? ref : await doc.getPageIndex(ref);
        const page = await doc.getPage(index + 1);
        if (activePreview !== request || pdfDoc !== doc) return;

        const base = page.getViewport({ scale: 1 });
        const point = destinationPoint(base, page.view, explicitDest);
        if (!previewLines.has(page)) previewLines.set(page, readPreviewLines(page, base).catch(() => []));
        const lines = await previewLines.get(page);
        if (activePreview !== request || pdfDoc !== doc || !request.element.isConnected) return;
        const statement = findStatement(lines, point, dest);
        const targetTop = statement ? statement.heading.top - 5 : point ? point.y - 18 : 0;
        const contextTop = Math.max(0, Math.min(base.height - 35, targetTop));
        const display = findDisplayCrop(lines, point, dest, base.width);
        const framed = statement?.bounds || display;
        const bounds = framed || {
          left: 0, right: base.width, top: contextTop, bottom: Math.min(base.height, contextTop + 260)
        };
        const left = Math.max(0, bounds.left);
        const top = Math.max(0, bounds.top);
        const width = Math.min(base.width, bounds.right) - left;
        const height = Math.min(base.height, bounds.bottom) - top;
        const cssScale = Math.min(PREVIEW_MAX_SCALE, Math.min(PREVIEW_MAX_WIDTH,
          window.innerWidth - PREVIEW_EDGE * 2 - 4) / width);
        if (!(width > 0 && height > 0 && cssScale > 0)) throw new Error('Empty PDF preview');
        const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
        const scale = cssScale * pixelRatio;

        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(width * scale);
        canvas.height = Math.ceil(height * scale);
        canvas.style.width = `${width * cssScale}px`;
        canvas.style.height = `${height * cssScale}px`;
        request.renderTask = page.render({
          canvasContext: canvas.getContext('2d'),
          viewport: page.getViewport({ scale }),
          transform: [1, 0, 0, 1, -left * scale, -top * scale],
          annotationMode: pdfjsLib.AnnotationMode.DISABLE
        });
        await request.renderTask.promise;
        request.renderTask = null;
        const image = display && typeof dest === 'string' && /^fig(?:ure)?\./i.test(dest)
          ? trimFigureSides(canvas, scale, cssScale) : canvas;
        image.setAttribute('role', 'img');
        image.setAttribute('aria-label', statement?.bounds ? 'Rendered PDF statement' :
          display ? 'Rendered PDF figure or equation' : 'Rendered PDF context');
        const children = framed ? [image] :
          [previewNotice('Context preview', 'link-preview-caption'), image];
        showPreviewContent(tooltip, request, ...children);
      } catch (err) {
        if (activePreview !== request || pdfDoc !== doc) return;
        console.warn('Failed to render link preview:', err);
        showPreviewContent(tooltip, request, previewNotice('Preview unavailable'));
      }
    }

    function bindLinkPreview(element) {
      if (element.dataset.hoverBound) return;
      element.dataset.hoverBound = '1';
      const show = () => {
        clearTimeout(linkPreviewHideTimer);
        if (activePreview?.element === element) return;
        hideLinkPreview();
        const link = getLinkDestination(element);
        if (!pdfDoc || link?.type !== 'internal') return;
        const request = { element, doc: pdfDoc, renderTask: null };
        activePreview = request;
        linkPreviewShowTimer = setTimeout(() => showInternalLinkPreview(link.dest, request), PREVIEW_DELAY_MS);
      };
      element.addEventListener('mouseenter', show);
      element.addEventListener('focus', () => { if (element.matches(':focus-visible')) show(); });
      const leave = () => {
        if (activePreview?.element !== element) return;
        clearTimeout(linkPreviewShowTimer);
        if (linkPreviewTooltip?.hidden === false) schedulePreviewHide();
        else hideLinkPreview();
      };
      element.addEventListener('mouseleave', leave);
      element.addEventListener('blur', leave);
      element.addEventListener('click', hideLinkPreview, { capture: true });
    }

    mainEl.addEventListener('scroll', hideLinkPreview, { passive: true });
    window.addEventListener('resize', hideLinkPreview);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && activePreview) hideLinkPreview();
    });

    // Purpose: Attaches hover handlers to all link annotations in a slot
    function attachLinkHoverHandlers(slot) {
      if (!slot.pdfLayer) return;

      slot.pdfLayer.querySelectorAll('.linkAnnotation a').forEach(bindLinkPreview);
    }

    // Purpose: Extracts destination info from a link element
    function getLinkDestination(link) {
      // Check if we already have tagged data (from addLinkAttributes)
      if (link.dataset.pdfExternalUrl) {
        return { type: 'external', url: link.dataset.pdfExternalUrl };
      }
      if (link.dataset.pdfDest) {
        try {
          return { type: 'internal', dest: JSON.parse(link.dataset.pdfDest) };
        } catch (_) {
          return { type: 'internal', dest: link.dataset.pdfDest };
        }
      }

      // For links created directly by PDF.js, check the href
      const href = link.getAttribute('href');
      if (!href) return null;

      // External links start with http://, https://, or other protocols
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
        return { type: 'external', url: href };
      }

      const fragment = href.replace(/^#/, '');
      if (!fragment) return null;
      try {
        if (fragment.startsWith('[')) return { type: 'internal', dest: JSON.parse(fragment) };
      } catch (_) {
        // A named destination can start with a bracket.
      }
      return { type: 'internal', dest: fragment };
    }

    let loadErrorBanner = document.getElementById('loadErrorBanner');
    let loadErrorMessage = document.getElementById('loadErrorMessage');
    let loadErrorCopy = document.getElementById('loadErrorCopy');
    let loadErrorCopyDefaultText = loadErrorCopy ? loadErrorCopy.textContent : 'Copy PDF link';
    let pendingLoadError = null;
    let loadErrorDomReadyListenerAttached = false;

const leftBar = document.getElementById('leftBar');

    // Purpose: Ensures load error DOM elements are initialized and cached
    function ensureLoadErrorElements() {
      if (!loadErrorBanner) {
        loadErrorBanner = document.getElementById('loadErrorBanner');
      }
      if (!loadErrorMessage) {
        loadErrorMessage = document.getElementById('loadErrorMessage');
      }
      if (!loadErrorCopy) {
        loadErrorCopy = document.getElementById('loadErrorCopy');
      }
      if (loadErrorCopy) {
        loadErrorCopyDefaultText = loadErrorCopy.textContent || loadErrorCopyDefaultText;
      }
    }

    // Purpose: Hides the load error banner and resets its state
    function hideLoadError() {
      ensureLoadErrorElements();
      pendingLoadError = null;
      if (loadErrorBanner) {
        loadErrorBanner.classList.add('hidden');
      }
      if (loadErrorCopy) {
        loadErrorCopy.disabled = true;
        loadErrorCopy.dataset.sourceUrl = '';
        loadErrorCopy.textContent = loadErrorCopyDefaultText;
      }
    }

    // Purpose: Displays the load error banner with a message and optional source URL
    function showLoadError(message, sourceUrl) {
      ensureLoadErrorElements();
      if (!loadErrorBanner || !loadErrorMessage) {
        pendingLoadError = { message, sourceUrl };
        if (!loadErrorDomReadyListenerAttached && document.readyState === 'loading') {
          loadErrorDomReadyListenerAttached = true;
          document.addEventListener('DOMContentLoaded', () => {
            const pending = pendingLoadError;
            pendingLoadError = null;
            if (pending) {
              showLoadError(pending.message, pending.sourceUrl);
            }
          }, { once: true });
        }
        return;
      }
      if (pendingLoadError && pendingLoadError.message === message && pendingLoadError.sourceUrl === sourceUrl) {
        pendingLoadError = null;
      }
      loadErrorMessage.textContent = message;
      if (loadErrorCopy) {
        if (sourceUrl) {
          loadErrorCopy.disabled = false;
          loadErrorCopy.dataset.sourceUrl = sourceUrl;
        } else {
          loadErrorCopy.disabled = true;
          loadErrorCopy.dataset.sourceUrl = '';
        }
        loadErrorCopy.textContent = loadErrorCopyDefaultText;
      }
      loadErrorBanner.classList.remove('hidden');
    }

    // Purpose: Sends a message to Chrome extension runtime and returns a promise
    function sendRuntimeMessage(message) {
      return new Promise((resolve, reject) => {
        if (!chrome.runtime?.sendMessage) {
          reject(new Error('Extension messaging is unavailable.'));
          return;
        }
        try {
          chrome.runtime.sendMessage(message, (response) => {
            const err = chrome.runtime.lastError;
            if (err) {
              reject(err);
            } else {
              resolve(response);
            }
          });
        } catch (err) {
          reject(err);
        }
      });
    }

    // Purpose: Normalizes PDF source URLs (e.g., converts Dropbox links to direct download)
    function normalizePdfSourceUrl(url) {
      if (!url) return url;
      try {
        const parsed = new URL(url, location.href);
        const host = parsed.hostname.toLowerCase();
        if (host === 'www.dropbox.com' || host === 'dropbox.com') {
          parsed.hostname = 'dl.dropboxusercontent.com';
          parsed.searchParams.set('dl', '0');
          return parsed.toString();
        }
      } catch (err) {
        // Ignore URL parsing issues; fall through to returning the original value.
      }
      return url;
    }

    // Purpose: Creates a validated deep clone of a PDF rectangle object
    function clonePdfRect(rect) {
      if (!rect) return null;
      const left = Number(rect.left);
      const right = Number(rect.right);
      const top = Number(rect.top);
      const bottom = Number(rect.bottom);
      if (
        !Number.isFinite(left) ||
        !Number.isFinite(right) ||
        !Number.isFinite(top) ||
        !Number.isFinite(bottom)
      ) {
        return null;
      }
      return { left, right, top, bottom };
    }

    // Purpose: Marks a PDF comment thread for deletion on save
    function markPdfThreadForDeletion(anno) {
      if (!anno || anno.type !== 'comment' || anno.origin !== 'pdf') return;
      deletedPdfThreads.push({
        page: anno.page,
        x: anno.x,
        y: anno.y,
        rect: clonePdfRect(anno.pdfRect)
      });
    }

    // Purpose: Safely escapes strings for use in CSS selectors
    function safeCssEscape(value) {
      if (typeof value !== 'string') value = String(value ?? '');
      if (window.CSS?.escape) return window.CSS.escape(value);
      return value.replace(/[\0-\x1F\x7F"'\\]/g, (ch) => {
        const hex = ch.charCodeAt(0).toString(16).padStart(2, '0');
        return `\\${hex} `;
      });
    }

    // Purpose: Reads the current state of a PDF form widget from the DOM
    function readWidgetDomState(widgetId) {
      if (!widgetId) return null;
      try {
        const selector = `[data-annotation-id="${safeCssEscape(widgetId)}"]`;
        const container = document.querySelector(selector);
        if (!container) {
          return null;
        }
        const field = container.matches('input, select, textarea')
          ? container
          : container.querySelector('input, select, textarea');
        if (!field) {
          return null;
        }
        let result = null;
        if (field.type === 'checkbox' || field.type === 'radio') {
          result = { type: field.type, checked: field.checked, value: field.value };
        } else if (field.tagName === 'SELECT') {
          const selected = Array.from(field.selectedOptions || []).map(opt => opt.value);
          result = { type: 'select', value: field.multiple ? selected : (selected[0] ?? '') };
        } else {
          result = { type: 'text', value: field.value };
        }
        return result;
      } catch (err) {
        return null;
      }
    }

    // Purpose: Commits pending PDF.js form field edits by blurring the active field
    function commitPdfJsFormEdits() {
      const active = document.activeElement;
      if (active && typeof active.blur === 'function' && active.closest('.pdf-annotation-layer')) {
        const changeEvent = new Event('change', { bubbles: true });
        try { active.dispatchEvent(changeEvent); } catch (_) {}
        active.blur();
      }
    }

    // Purpose: Attaches click handler to copy PDF URL button in error banner
    function attachLoadErrorCopyHandler() {
      ensureLoadErrorElements();
      if (!loadErrorCopy || loadErrorCopy.dataset.handlerAttached === '1') {
        return;
      }
      loadErrorCopy.dataset.handlerAttached = '1';
      loadErrorCopy.addEventListener('click', async () => {
        const url = loadErrorCopy.dataset.sourceUrl;
        if (!url) return;
        try {
          await navigator.clipboard.writeText(url);
          loadErrorCopy.textContent = 'Copied!';
          setTimeout(() => {
            loadErrorCopy.textContent = loadErrorCopyDefaultText;
          }, 1500);
        } catch (err) {
          console.warn('Clipboard copy failed, falling back to prompt', err);
          window.prompt('Copy PDF URL:', url);
        }
      });
    }

    attachLoadErrorCopyHandler();
    document.addEventListener('DOMContentLoaded', attachLoadErrorCopyHandler, { once: true });

    // Purpose: Sets the control width CSS variable based on leftBar dimensions
    function setControlWidth() {
      const lb = leftBar?.getBoundingClientRect();

      if (mainEl && lb && leftBar) { // Added leftBar check
        const activeTool = document.body.classList.contains('tool-mode-active');
        leftBar.style.display = 'flex';
        leftBar.classList.toggle('tool-mode', activeTool);
        mainEl.style.cursor = activeTool ? 'crosshair' : 'auto';
        if (!activeTool) {
          const lbWidth = lb.width || 0;
          if (lbWidth > 0) {
            mainEl.style.paddingLeft = '';
          }
        }
      }

      // The control width logic
      const w = lb ? Math.max(120, Math.floor(lb.width / 2) - 8) : 180;
      document.documentElement.style.setProperty('--control-width', `${w}px`);
    }

    const saveBtn = el('saveBtn');
    const identityBtn = el('identityBtn'), textTool = el('textTool'), commentTool = el('commentTool'), signatureTool = el('signatureTool');
    const selectTextTool = el('selectTextTool');
    const zoomOutBtn = el('zoomOutBtn'), zoomInBtn = el('zoomInBtn'), fitWidthBtn = el('fitWidthBtn'), toggleReaderBtn = el('toggleReaderBtn');
    const prevPageBtn = el('prevPageBtn'), nextPageBtn = el('nextPageBtn');

    const helpBtn = el('helpBtn'), helpModal = el('helpModal'), helpClose = el('helpClose');
    const presentBtn = el('presentBtn');

    const textStylePanel = el('textStylePanel'),
          textFontFamily = el('textFontFamily'),
          textFontSize = el('textFontSize'),
          textBoldBtn = el('textBoldBtn'),
          textItalicBtn = el('textItalicBtn'),
          textColor = el('textColor');

    const identityModal = el('identityModal'),
          identityName = el('identityName'),
          identityClose = el('identityClose'),
          identityClear = el('identityClear'),
          identitySave = el('identitySave'),
          identitySignatureCanvas = el('identitySignatureCanvas'),
          identityCtx = identitySignatureCanvas.getContext('2d');

    const cs = {
      panel: el('commentSidebar'),
      title: el('csTitle'),
      thread: el('csThread'),
      authorName: el('csAuthorName'),
      identityBtn: el('csIdentityBtn'),
      text: el('csText'),
      post: el('csPost'),
      hide: el('csReplyClose')
    };

    const searchInput = el('searchInput'),
          searchPrevBtn = el('searchPrevBtn'),
          searchNextBtn = el('searchNextBtn'),
          searchStatus = el('searchStatus');

    // Purpose: Clamps a value between minimum and maximum bounds
    function clamp(i, min, max) {
      return Math.max(min, Math.min(max, i));
    }

// Purpose: Calculates the range of pages to render around the center page
function pageWindow(centerIndex){
  if(!pdfDoc) return [1,1];
  const pc = pdfDoc.numPages;
  const p = clamp(centerIndex+1, 1, pc); // 1-based page number
  const SPAN = PAGE_WINDOW_SPAN; // how many pages around current to render
  return [Math.max(1, p-SPAN), Math.min(pc, p+SPAN)];
}

// Purpose: Renders only the pages within the window around the current page
async function renderWindowAroundCurrent(){
  if(!pdfDoc) return;
  const [start, end] = pageWindow(currentPageIndex);

  const scale = currentScale;
  const density = dpr;
  const center = currentPageIndex + 1;
  const paint = i => {
    const slot = ensurePageSlot(i);
    if (slot.paint?.scale === scale && slot.paint?.density === density) return slot.paint.promise;
    if (slot.renderTask) slot.renderTask.cancel();
    const paint = { scale, density, promise: null };
    slot.paint = paint;
    paint.promise = renderPage(i, slot, paint).then(async rendered => {
      if (rendered && currentTool === 'selectText' && slot.paint === paint) await renderTextLayer(i);
    }).catch(err => {
      if (slot.paint === paint) slot.paint = null;
      if (err?.name !== 'RenderingCancelledException') console.warn('Page render failed', i, err);
    });
    return paint.promise;
  };
  await paint(center);
  if (center !== currentPageIndex + 1 || scale !== currentScale || density !== dpr) return;
  for (let i = start; i <= end; i++) if (i !== center) void paint(i);
  for (const slot of pages) {
    if (!slot?.paint || Math.abs(slot.num - center) <= PAGE_WINDOW_SPAN + 3) continue;
    slot.paint = null;
    slot.renderTask?.cancel();
    slot.pdfRenderToken++;
    slot.pdfLayer.replaceChildren();
    slot.canvas.width = slot.canvas.height = 1;
  }
}

function pageAtY(y) {
  if (readerMode) return pages[currentPageIndex]?.canvas.parentElement;
  let lo = 0, hi = pages.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pages[mid].canvas.parentElement.getBoundingClientRect().bottom < y) lo = mid + 1;
    else hi = mid;
  }
  const next = pages[lo]?.canvas.parentElement;
  const prev = pages[lo - 1]?.canvas.parentElement;
  return prev && next && next.getBoundingClientRect().top - y > y - prev.getBoundingClientRect().bottom ? prev : next;
}

// Purpose: Updates current page index based on scroll position
function updateCurrentPageFromScroll(){
  if(!pdfDoc) return;
  const container = mainEl.getBoundingClientRect();
  const wrap = pageAtY(container.top + mainEl.clientHeight / 2);
  const bestIndex = wrap ? Number(wrap.dataset.page) - 1 : currentPageIndex;
  if (bestIndex !== currentPageIndex) {
    currentPageIndex = bestIndex;
    updatePageInfo();
  }
  renderWindowAroundCurrent();
}

// Consolidated scroll event handler (combines page updates, text toolbar positioning, and scrolling class)
// Replaces 3 separate mainEl scroll listeners that were scattered throughout the code
let visTimer = null;
mainEl.addEventListener('scroll', ()=>{
  // Update current page indicator (throttled)
  if (visTimer) clearTimeout(visTimer);
  visTimer = setTimeout(updateCurrentPageFromScroll, SCROLL_THROTTLE_MS);

  // Reposition text toolbar if active (was separate listener at ~line 2966)
  if (typeof textToolbarTarget !== 'undefined' && textToolbarTarget) {
    positionTextToolbar(textToolbarTarget);
  }

  // Add is-scrolling class for UI hiding during scroll (was separate listener at ~line 2970)
  mainEl.classList.add('is-scrolling');
  if (scrollTimer) clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    mainEl.classList.remove('is-scrolling');
  }, 150);
}, { passive: true });


    // Purpose: Returns the base zoom scale, defaulting to 1 if invalid
    function getBaseScale() {
      const base = defaultWidthScale || 1;
      return base > 0 ? base : 1;
    }

    // Purpose: Converts absolute scale to relative scale ratio
    function getRelativeScale(scale = currentScale) {
      const base = getBaseScale();
      return clamp(scale / base, ZOOM_STEPS[0], ZOOM_STEPS[ZOOM_STEPS.length - 1]);
    }

    // Purpose: Finds the nearest zoom step index for a given relative scale ratio
    function snapIndexFromRelative(ratio) {
      let best = 0, d = 1e9;
      for (let i = 0; i < ZOOM_STEPS.length; i++) {
        const di = Math.abs(ZOOM_STEPS[i] - ratio);
        if (di < d) {
          d = di;
          best = i;
        }
      }
      return best;
    }

    // Purpose: Calculates the main content area dimensions excluding padding
    function getMainContentSize() {
      const s = getComputedStyle(mainEl);
      const padX = parseFloat(s.paddingLeft || '0') + parseFloat(s.paddingRight || '0');
      const padY = parseFloat(s.paddingTop || '0') + parseFloat(s.paddingBottom || '0');
      return {
        width: Math.max(0, mainEl.clientWidth - padX),
        height: Math.max(0, mainEl.clientHeight - padY)
      };
    }

    // Purpose: Computes the optimal scale to fit the current page in reader mode
    async function computeReaderFitScale() {
      if (!pdfDoc) return currentScale;
      const p = await pdfDoc.getPage(clamp(currentPageIndex + 1, 1, pdfDoc.numPages));
      const vp = p.getViewport({ scale: 1 });
      const { width: w, height: h } = getMainContentSize();
      if (w <= 0 || h <= 0) return currentScale;
      return clamp(Math.min(w / vp.width, h / vp.height), MIN_SCALE, MAX_SCALE);
    }

    // Purpose: Sets the current annotation tool and updates UI state
    function setTool(name) {
      currentTool = name;
      [textTool, commentTool, signatureTool, selectTextTool].forEach(b => b && b.classList.remove('active'));
      if (name === 'textOnce' && textTool) textTool.classList.add('active');
      if (name === 'commentOnce' && commentTool) commentTool.classList.add('active');
      if (name === 'signatureOnce' && signatureTool) signatureTool.classList.add('active');
      if (name === 'selectText' && selectTextTool) selectTextTool.classList.add('active');
      updateInteractionModes();
      const isToolMode = name === 'textOnce' || name === 'commentOnce' || name === 'signatureOnce';
      document.body.classList.toggle('tool-mode-active', isToolMode);
      updateModeIndicator();
      setControlWidth(); // Re-calculate padding and visibility
    }

    // Purpose: Updates the mode indicator text and styling
    function updateModeIndicator() {
      if (!modeIndicator) return;
      const label = TOOL_LABELS[currentTool] || TOOL_LABELS.select;
      modeIndicator.textContent = label;
      modeIndicator.classList.toggle('is-active', currentTool !== 'select');
    }

    updateModeIndicator();
    setControlWidth();

    // Purpose: Updates the user identity display in the comment sidebar
    function updateIdentityDisplay() {
      if (cs.authorName) cs.authorName.textContent = userName || 'Set name';
    }

    // Purpose: Updates toolbar button states and titles
    function updateToolbarStates() {
      if (saveBtn) saveBtn.disabled = !pdfDoc;
      if (toggleReaderBtn) toggleReaderBtn.classList.toggle('active', readerMode);
      if (identityBtn) identityBtn.title = userName ? `Signed in as ${userName}` : 'Set name & signature';
    }


    // Purpose: Updates layer interaction modes based on current tool
    function updateInteractionModes() {
      const selecting = currentTool === 'selectText';
      const toolActive  = (currentTool === 'textOnce' ||
                           currentTool === 'commentOnce' ||
                           currentTool === 'signatureOnce');
      pages.forEach(slot => {
        if (!slot) return;
        if (slot.textLayer) {
          slot.textLayer.classList.toggle('hidden', !selecting);
          slot.textLayer.style.pointerEvents = selecting ? 'auto' : 'none';
        }
        if (slot.layer) {
          slot.layer.style.pointerEvents = toolActive ? 'auto' : 'none';
        }
        if (slot.pdfLayer) {
          const shouldBlockPdfLayer = selecting || toolActive;
          slot.pdfLayer.style.pointerEvents = shouldBlockPdfLayer ? 'none' : 'auto';
        }
      });
      if (selecting) void renderTextLayersInWindow();
    }

    // Purpose: Sets the currently selected annotation element
    function setSelectedAnnotation(el) {
      if (selectedAnnoEl && selectedAnnoEl !== el) selectedAnnoEl.classList.remove('selected');
      selectedAnnoEl = el || null;
      if (selectedAnnoEl) selectedAnnoEl.classList.add('selected');
    }

    // Purpose: Converts hex color code to RGB object with normalized values
    function toRgb(hex) {
      const r = parseInt(hex.substr(1, 2), 16) / 255,
            g = parseInt(hex.substr(3, 2), 16) / 255,
            b = parseInt(hex.substr(5, 2), 16) / 255;
      return { r, g, b };
    }

    // Purpose: Escapes HTML special characters to prevent XSS
    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    // Purpose: Creates or retrieves a page slot with canvas and layers for the given page number
    function ensurePageSlot(num) {
      let slot = pages[num - 1];
      if (slot) return slot;

      const canvas = document.createElement('canvas');
      const textLayer = document.createElement('div');
      textLayer.className = 'textLayer hidden';
      const pdfLayer = document.createElement('div');
      pdfLayer.className = 'pdf-annotation-layer annotationLayer';
      const layer = document.createElement('div');
      layer.className = 'layer';
      const wrap = document.createElement('div');
      wrap.className = 'page';
      wrap.dataset.page = num;

      wrap.appendChild(canvas);
      wrap.appendChild(textLayer);
      wrap.appendChild(pdfLayer);
      wrap.appendChild(layer);
      pagesEl.appendChild(wrap);

      slot = {
        num,
        canvas,
        ctx: canvas.getContext('2d'),
        pdfLayer,
        layer,
        textLayer,
        baseW: 0,
        baseH: 0,
        renderTask: null,
        pdfRenderTask: null,
        pdfAnnotationLayer: null,
        pdfRenderToken: 0
      };
      pages[num - 1] = slot;

      attachLayerEvents(layer, num);
      sizePageSlot(slot);
      return slot;
    }

    function sizePageSlot(slot) {
      const width = (slot.baseW || defaultPageBox?.width || 612) * currentScale;
      const height = (slot.baseH || defaultPageBox?.height || 792) * currentScale;
      const wrap = slot.canvas.parentElement;
      wrap.style.width = slot.canvas.style.width = `${width}px`;
      wrap.style.height = slot.canvas.style.height = `${height}px`;
      slot.layer.style.transform = `scale(${currentScale})`;
    }

    // Purpose: Cancels all active page rendering tasks
    function cancelAllPageRenders() {
      pages.forEach(s => {
        if (s && s.renderTask) {
          try {
            s.renderTask.cancel();
          } catch (_) {}
          s.renderTask = null;
        }
        if (s) {
          s.pdfRenderToken++;
          if (s.pdfRenderTask && typeof s.pdfRenderTask.cancel === 'function') {
            try { s.pdfRenderTask.cancel(); } catch (_) {}
          }
          s.pdfRenderTask = null;
          s.pdfAnnotationLayer = null;
          if (s.pdfLayer) s.pdfLayer.innerHTML = '';
        }
      });
    }

// Purpose: Navigates to a specific page number
function goToPageNumber(n){
  if(!pdfDoc) return;
  currentPageIndex = clamp(n-1, 0, pdfDoc.numPages-1);
  if (readerMode) {
    applyReaderLayout();
    mainEl.scrollTop = 0; mainEl.scrollLeft = 0;
  } else {
    const t = pagesEl.querySelector(`.page[data-page="${currentPageIndex+1}"]`);
    if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  updatePageInfo();
  renderWindowAroundCurrent();
}

    // Purpose: Synchronizes PDF annotation layer transform with viewport
    function syncPdfLayerTransform(slot, viewport) {
      if (!slot?.pdfLayer) return;
      const width = viewport?.width ?? ((slot.baseW || 0) * currentScale);
      const height = viewport?.height ?? ((slot.baseH || 0) * currentScale);
      slot.pdfLayer.style.width = `${width}px`;
      slot.pdfLayer.style.height = `${height}px`;
      slot.pdfLayer.style.left = '0';
      slot.pdfLayer.style.top = '0';
      slot.pdfLayer.style.transformOrigin = '0 0';
      slot.pdfLayer.style.transform = '';
    }

    // Purpose: Renders a single PDF page to canvas with annotations
 async function renderPage(num, slot, paint) {
  const doc = pdfDoc;
  const page = await doc.getPage(num);
  if (pdfDoc !== doc || slot.paint !== paint || paint.scale !== currentScale) return false;
  const base = page.getViewport({ scale: 1 });
  // Create viewport at logical scale for UI calculations
  const logicalViewport = page.getViewport({ scale: currentScale });
  // Create viewport at physical (DPR-scaled) resolution for crisp rendering
  const viewport = page.getViewport({ scale: paint.scale * paint.density });
  const previousTask = slot.renderTask;
  if (previousTask) {
    previousTask.cancel();
    await previousTask.promise.catch(() => {});
    if (pdfDoc !== doc || slot.paint !== paint || paint.scale !== currentScale) return false;
  }
  slot.baseW = base.width;
  slot.baseH = base.height;
  sizePageSlot(slot);

  // Canvas buffer is physical pixels (for crisp rendering)
  const rw = Math.ceil(viewport.width);
  const rh = Math.ceil(viewport.height);
  if (slot.canvas.width !== rw || slot.canvas.height !== rh) {
    slot.canvas.width = rw;
    slot.canvas.height = rh;
  }

  slot.layer.style.width = `${base.width}px`;
  slot.layer.style.height = `${base.height}px`;
  slot.layer.style.transform = `scale(${currentScale})`;
  syncPdfLayerTransform(slot, logicalViewport);

  slot.textLayer.style.width = `${logicalViewport.width}px`;
  slot.textLayer.style.height = `${logicalViewport.height}px`;
  slot.textLayer.style.transform = '';

  if (slot.renderTask) {
    try {
      slot.renderTask.cancel();
    } catch (_) {}
  }
  // No transform needed - viewport is already at correct physical resolution
  const renderParams = {
    canvasContext: slot.ctx,
    viewport,
    annotationMode: pdfjsLib?.AnnotationMode?.DISABLE || 0
  };
  const task = slot.renderTask = page.render(renderParams);
  try {
    await task.promise;
  } finally {
    if (slot.renderTask === task) slot.renderTask = null;
  }

  if (slot.paint !== paint || paint.scale !== currentScale) return false;
  await renderPdfAnnotations(slot, page, logicalViewport);
  return true;
}

    // Purpose: Renders the text selection layer for a page
    async function renderTextLayer(num) {
      const slot = ensurePageSlot(num);
      if (!slot.textLayer) return;

      slot.textLayer.innerHTML = '';
      const page = await pdfDoc.getPage(num);
      const viewport = page.getViewport({ scale: currentScale });
      slot.textLayer.style.setProperty('--scale-factor', String(viewport.scale));

      const textContent = await page.getTextContent({ includeMarkedContent: true });

      const task = pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: slot.textLayer,
        viewport,
        enhanceTextSelection: true
      });
      await task.promise;
    }

    // Purpose: Renders PDF.js native annotations (forms, links, etc.) for a page
    async function renderPdfAnnotations(slot, page, viewport) {
      if (!slot.pdfLayer) return;
      slot.pdfRenderToken++;
      const renderToken = slot.pdfRenderToken;
      if (slot.pdfRenderTask && typeof slot.pdfRenderTask.cancel === 'function') {
        try { slot.pdfRenderTask.cancel(); } catch (_) {}
      }
      slot.pdfRenderTask = null;
      slot.pdfAnnotationLayer = null;

      if (slot.pdfLayer) {
        const parent = slot.pdfLayer.parentElement;
        if (parent) {
          const replacement = slot.pdfLayer.cloneNode(false);
          parent.replaceChild(replacement, slot.pdfLayer);
          slot.pdfLayer = replacement;
        } else {
          slot.pdfLayer.innerHTML = '';
        }
        syncPdfLayerTransform(slot, viewport);
      }
      const allAnnots = await page.getAnnotations({ intent: 'display' });

      // Drop sticky-note comments; we render our own pins/threads for those.
      const annotations = allAnnots.filter(a => {
        const t = a.annotationType ?? a.subtype ?? a.subType;
        // Filter out Text annotations (type 1) and Popup annotations (types 16 and 28)
        // Acrobat creates type 16 Popups, other tools may create type 28
        return !(t === 1 || t === 'Text' || t === 16 || t === 28 || t === 'Popup');
      });
      if (!annotations || !annotations.length) {
        slot.pdfRenderTask = null;
        return;
      }
      const AnnotationLayerClass = pdfjsLib?.AnnotationLayer;
      if (typeof AnnotationLayerClass !== 'function') {
        console.warn('Annotation layer class missing; skipping interactive annotations.');
        return;
      }
      const viewportForAnnots = viewport.clone({ dontFlip: false });
      const nullL10n = pdfjsLib?.NullL10n || {
        get(str) { return Promise.resolve(str); },
        translate() { return Promise.resolve(); }
      };
      const layer = new AnnotationLayerClass({
        div: slot.pdfLayer,
        accessibilityManager: null,
        annotationCanvasMap: null,
        l10n: nullL10n,
        page,
        viewport: viewportForAnnots
      });
      const renderTask = layer.render({
        annotations,
        intent: 'display',
        viewport: viewportForAnnots,
        renderInteractiveForms: true,
        annotationStorage: pdfDoc?.annotationStorage,
        linkService: annotationLinkService,
        downloadManager: null
      });
      slot.pdfRenderTask = renderTask;
      try {
        if (renderTask && 'promise' in renderTask && renderTask.promise) {
          await renderTask.promise;
        } else {
          await renderTask;
        }
        if (slot.pdfRenderToken === renderToken) {
          slot.pdfAnnotationLayer = layer;
          // Attach hover handlers to link annotations
          attachLinkHoverHandlers(slot);
        }
      } catch (err) {
        if (!(err && err.name === 'RenderingCancelledException')) {
          console.warn('Annotation layer render failed', err);
        }
      }
    }

    async function renderTextLayersInWindow() {
      if (!pdfDoc) return;
      const [start, end] = pageWindow(currentPageIndex);
      await Promise.all(Array.from({ length: end - start + 1 }, (_, i) => renderTextLayer(start + i)));
    }

    // Purpose: Re-renders all pages and annotations after scale or state changes
    async function renderAll() {
      if (isRendering) {
        rerenderQueued = true;
        return;
      }
      isRendering = true;

      pagesEl.querySelectorAll('.text-anno, .sig-anno, .comment-pin, .markup-anno').forEach(el => el.remove());

      try {
        const keepPos = pagesEl.scrollHeight > 0
          ? (pagesEl.scrollHeight - mainEl.clientHeight > 0
              ? mainEl.scrollTop / (pagesEl.scrollHeight - mainEl.clientHeight)
              : 0)
          : 0;

        clearSearch();
        cancelAllPageRenders();
        pagesEl.innerHTML = '';
        pages.length = 0;

        setSelectedAnnotation(null);
        hideTextToolbar();

        for (let i=1; i<=pdfDoc.numPages; i++) { ensurePageSlot(i); }
        await renderWindowAroundCurrent();
        if (currentTool === 'selectText') await renderTextLayersInWindow();

        rehydrateAnnotations();

        if (pagesEl.scrollHeight > 0) {
          const total = pagesEl.scrollHeight - mainEl.clientHeight;
          if (total > 0) mainEl.scrollTop = keepPos * total;
        }

        updatePageInfo();
        renderWindowAroundCurrent();
        applyReaderLayout();
      } finally {
        isRendering = false;
        if (rerenderQueued) {
          rerenderQueued = false;
          renderAll();
        }
      }
    }

    // Purpose: Restores annotations from state to the DOM after re-render
    function rehydrateAnnotations() {
      if (!pdfDoc) return;
      for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
        const slot = ensurePageSlot(pageNum);
        const list = annotations[String(pageNum)] || [];
        for (const a of list) {
          if (a.type === 'comment' && !a.thread) {
            a.thread = [];
          }
          addAnnotationElement(slot.layer, pageNum, a, { addToState: false });
        }
      }
    }

    // Purpose: Extracts author name from a PDF annotation object
    function getAuthor(an) {
      return (
        (an.title && an.title.trim()) ||
        (an.t && String(an.t).trim()) ||
        (an.titleObj?.str && an.titleObj.str.trim()) ||
        ''
      );
    }

    // Purpose: Imports existing comment annotations from the PDF document
    async function importPdfComments(doc = pdfDoc) {
      if (!doc) return;

      let maxId = nextAnnoId;
      for (const key in annotations) {
        const list = annotations[key];
        if (Array.isArray(list)) for (const a of list) if (a.id >= maxId) maxId = a.id + 1;
      }

      async function readPageComments(pNum) {
            const page = await doc.getPage(pNum);
            const vp = page.getViewport({ scale: 1 });
            const ph = vp.height;

            const annots = await page.getAnnotations({ intent: 'display' });
            if (!annots || !annots.length) return null;

            const texts = annots.filter(an =>
              (an.subtype || an.subType || an.annotationType) === 'Text' || an.annotationType === 1
            );
            if (!texts.length) return null;

            const byId = new Map();
            const getId = (an) => an.id || an.annotationId || (an.ref ? String(an.ref) : null);
            for (const an of texts) {
              const id = getId(an);
              if (id) byId.set(id, { ...an });
            }

            const rootOf = (id) => {
              let cur = byId.get(id), safety = 0;
              while (cur && cur.inReplyTo && byId.has(cur.inReplyTo) && safety++ < 32) {
                cur = byId.get(cur.inReplyTo);
              }
              return cur;
            };

            const groups = new Map();
            for (const an of byId.values()) {
              const root = an.inReplyTo ? rootOf(an.inReplyTo) : an;
              const rootId = getId(root);
              if (!rootId) continue;
              let g = groups.get(rootId);
              if (!g) {
                g = { root: root, replies: [] };
                groups.set(rootId, g);
              }
              if (an !== root) g.replies.push(an);
            }

            const pageAnnotations = [];
            for (const g of groups.values()) {
              const r = (g.root.rect || []).map(Number);
              if (r.length < 4) continue;
              const left = Math.min(r[0], r[2]);
              const right = Math.max(r[0], r[2]);
              const top = Math.max(r[1], r[3]);
              const bottom = Math.min(r[1], r[3]);
              const x = left;
              const y = ph - top;
              const pdfRect = { left, right, top, bottom };

              const thread = [];
              const rootAuthor = getAuthor(g.root) || 'Imported Author';
              const rootText = (g.root.contentsObj?.str || g.root.contents || g.root.content || '').trim();
              if (rootText) thread.push({ author: rootAuthor, text: rootText, time: '', imported: true });

              const sortedReplies = g.replies.sort((a, b) => (a.creationDate || '').localeCompare(b.creationDate || ''));

              for (const rep of sortedReplies) {
                const repAuthor = getAuthor(rep) || 'Imported Author';
                const repText = (rep.contentsObj?.str || rep.contents || rep.content || '').trim();
                if (repText) thread.push({ author: repAuthor, text: repText, time: '', imported: true });
              }

              if (thread.length > 0) {
                pageAnnotations.push({
                  page: pNum,
                  x,
                  y,
                  thread,
                  type: 'comment',
                  origin: 'pdf',
                  _importedCount: thread.length,
                  pdfRect
                });
              }
            }
            return { pageNum: pNum, annotations: pageAnnotations };
      }
      const results = [];
      for (let first = 1; first <= doc.numPages && pdfDoc === doc; first += 4) {
        const batch = Array.from({ length: Math.min(4, doc.numPages - first + 1) },
          (_, i) => readPageComments(first + i));
        results.push(...await Promise.all(batch));
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (pdfDoc !== doc) return;
      maxId = Math.max(maxId, nextAnnoId);
      // Assign IDs after scanning, including any notes already added by the reader.
      for (const result of results) {
        if (!result || !result.annotations.length) continue;
        const pageKey = String(result.pageNum);
        if (!annotations[pageKey]) annotations[pageKey] = [];
        for (const anno of result.annotations) {
          if (anno.type === 'comment') normalizeCommentAnnotation(anno);
          anno.id = maxId++;
          annotations[pageKey].push(anno);
          const slot = pages[anno.page - 1];
          if (slot) addAnnotationElement(slot.layer, anno.page, anno, { addToState: false });
        }
      }
      
      nextAnnoId = maxId;
    }

    // Purpose: Clears search results and resets search UI state
    function clearSearch() {
      searchResults.forEach(res => res.element?.remove());
      searchResults = [];
      currentMatchIndex = -1;
      searchStatus.textContent = '0 / 0';
      searchInput.value = '';
      lastSearchQuery = '';
      searchDirty = false;
      if (searchContainer) {
        searchContainer.classList.remove('has-query');
      }
    }

    // Purpose: Updates the active search highlight and scrolls to it
    function updateActiveHighlight() {
      const hasResults = searchResults.length > 0;
      searchNextBtn.disabled = !hasResults;
      searchPrevBtn.disabled = !hasResults;

      if (!hasResults) {
        searchStatus.textContent = '0 / 0';
        return;
      }

      if (currentMatchIndex === -1 && searchResults.length > 0) currentMatchIndex = 0;
      if (currentMatchIndex < 0) return;

      searchResults.forEach((res, index) => {
        res.element?.classList.toggle('current-match', index === currentMatchIndex);
      });

      const currentResult = searchResults[currentMatchIndex];
      if (currentResult && currentResult.element) {
        currentResult.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        searchStatus.textContent = `${currentMatchIndex + 1} / ${searchResults.length}`;
      }
    }

    // Purpose: Performs text search across all pages and highlights matches
    async function performSearch() {
      if (!pdfDoc) return;
      const query = (searchInput.value || '').trim().toLowerCase();
      lastSearchQuery = query;

      searchResults.forEach(res => res.element?.remove());
      searchResults = [];
      currentMatchIndex = -1;

      if (!query) {
        updateActiveHighlight();
        searchDirty = false;
        return;
      }

      for (let i = 1; i <= pdfDoc.numPages; i++) {
        const page = await pdfDoc.getPage(i);
        const slot = ensurePageSlot(i);
        const { height: pageH } = page.getViewport({ scale: 1 });
        const textContent = await page.getTextContent();

        for (const item of textContent.items) {
          const itemText = item.str.toLowerCase();
          if (itemText.includes(query)) {
            let startIndex = 0;
            while ((startIndex = itemText.indexOf(query, startIndex)) > -1) {
              const [sX, sY, eX, eY, tX, tY] = item.transform;
              const itemW = item.width;

              const highlight = document.createElement('div');
              highlight.className = 'search-highlight';

              const startPos = tX + (itemW * (startIndex / item.str.length));
              const matchWidth = itemW * (query.length / item.str.length);

              highlight.style.left = `${startPos}px`;
              highlight.style.top = `${pageH - tY - (item.height * 0.8)}px`;
              highlight.style.width = `${matchWidth}px`;
              highlight.style.height = `${item.height}px`;

              slot.layer.appendChild(highlight);
              searchResults.push({ pageNum: i, element: highlight });

              startIndex += query.length;
            }
          }
        }
      }
      updateActiveHighlight();
      searchDirty = false;
    }

    // Purpose: Loads a PDF from byte array and initializes the viewer
    async function loadPdfBytesArray(buf) {
      hideLinkPreview();
      const data = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      const stable = data.slice ? data.slice() : new Uint8Array(data);
      pdfBytes = stable;
      originalPdfBytes = stable.slice();

      const loading = pdfjsLib.getDocument({ data: pdfBytes });
      pdfDoc = await loading.promise;

      printPrepared = false;
      printInFlight = null;
      if (printContainer) printContainer.innerHTML = '';

      annotations = {};
      nextAnnoId = 1;
      deletedPdfThreads.length = 0;

      const doc = pdfDoc;
      defaultPageBox = (await doc.getPage(1)).getViewport({ scale: 1 });
      cancelAllPageRenders();
      pagesEl.replaceChildren();
      pages.length = 0;

      readerMode = false;
      currentPageIndex = 0;

      const baseScale = await computeWidthScale(DEFAULT_WIDTH_FRACTION);
      if (Number.isFinite(baseScale)) {
        defaultWidthScale = baseScale;
        currentScale = baseScale;
        readerPrevScale = baseScale;
      } else {
        currentScale = 1;
        defaultWidthScale = currentScale;
        readerPrevScale = 1;
      }

      for (let i = 1; i <= doc.numPages; i++) ensurePageSlot(i);
      applyReaderLayout();
      mainEl.scrollTop = mainEl.scrollLeft = 0;
      await renderWindowAroundCurrent();
      // Imported notes must not block the first visible page.
      void importPdfComments(doc).catch(err => console.warn('PDF comment import failed', err));
      updatePageInfo();
      setTool('select');
      hideTextToolbar();
      clearSearch();
      closeCommentUI();
      updateToolbarStates();

      if (mainEl) {
        requestAnimationFrame(() => {
          if (document.activeElement !== mainEl) {
            mainEl.focus({ preventScroll: true });
          }
        });
      }
    }

    // Legacy file input code removed - PDFs are now loaded via extension interception

    // Purpose: Maps font family, weight, and style to PDFLib standard font name
    function fontKeyFor(f, w, s) {
      const fam = /times/i.test(f || '') ? 'Times' : (/courier/i.test(f || '') ? 'Courier' : 'Helvetica');
      const bold = String(w || '').toLowerCase() === 'bold';
      const italic = String(s || '').toLowerCase() === 'italic';
      if (fam === 'Helvetica') {
        if (bold && italic) return 'HelveticaBoldOblique';
        if (bold) return 'HelveticaBold';
        if (italic) return 'HelveticaOblique';
        return 'Helvetica';
      }
      if (fam === 'Times') {
        if (bold && italic) return 'TimesBoldItalic';
        if (bold) return 'TimesBold';
        if (italic) return 'TimesItalic';
        return 'TimesRoman';
      }
      if (bold && italic) return 'CourierBoldOblique';
      if (bold) return 'CourierBold';
      if (italic) return 'CourierOblique';
      return 'Courier';
    }

    // Purpose: Wraps text into lines that fit within a maximum width
    function wrapLines(text, pdfFont, size, maxWidth) {
      const paras = (text || '').replace(/\r\n/g, '\n').split('\n');
      const out = [];
      for (const para of paras) {
        const words = para.split(/\s+/);
        let line = '';
        for (const w of words) {
          const test = line ? line + ' ' + w : w;
          const width = pdfFont.widthOfTextAtSize(test, size);
          if (width <= maxWidth) {
            line = test;
          } else {
            if (line) out.push(line);
            line = w;
          }
        }
        out.push(line);
      }
      return out;
    }

    saveBtn.onclick = async () => {
      if (!pdfBytes || !pdfDoc) {
        alert('Open a PDF first.');
        return;
      }


      // Purpose: Finds the nearest existing Text annotation reference for comment threading
      function findNearestTextAnnotRef(doc, annotsArray, target, tol = 32) {
          try {
            const N = PDFLib.PDFName;
            const arr = annotsArray.asArray ? annotsArray.asArray() : (annotsArray.array || []);
            let bestRef = null, bestScore = 1e12;
            for (const ref of arr) {
              const dict = doc.context.lookup(ref);
              if (!dict || String(dict.get(N.of('Subtype'))) !== '/Text') continue;
              const rect = dict.get(N.of('Rect'));
              if (!rect || !rect.asArray) continue;
              const nums = rect.asArray().map(n =>
               n?.number !== undefined ? n.number : (n?.asNumber ? n.asNumber() : Number(n))
              );
              const [x1,y1,x2,y2] = nums;
              const rx1 = Math.min(x1, x2);
              const rx2 = Math.max(x1, x2);
              const ry1 = Math.min(y1, y2);
              const ry2 = Math.max(y1, y2);
              if (target?.rect) {
                const rectTarget = target.rect;
                const d = Math.max(
                  Math.abs(rx1 - rectTarget.left),
                  Math.abs(rx2 - rectTarget.right),
                  Math.abs(ry1 - rectTarget.bottom),
                  Math.abs(ry2 - rectTarget.top)
                );
                if (d <= tol && d < bestScore) {
                  bestRef = ref;
                  bestScore = d;
                }
              } else if (target && Number.isFinite(target.x) && Number.isFinite(target.y)) {
                const dx = rx1 - target.x;
                const dy = ry2 - target.y;
                if (Math.abs(dx) <= tol && Math.abs(dy) <= tol) {
                  const dist = dx * dx + dy * dy;
                  if (dist < bestScore) {
                    bestScore = dist;
                    bestRef = ref;
                  }
                }
              }
            }
            return bestRef;
          } catch { return null; }
      }


      try {
        let sourceBytes = (pdfBytes && pdfBytes.length) ? pdfBytes : null;
        if ((!sourceBytes || sourceBytes.length === 0) && originalPdfBytes?.length) {
          sourceBytes = originalPdfBytes;
        }

        if (!sourceBytes || sourceBytes.length === 0) {
          // Try to reload from original source
          const u = new URL(location.href);
          const src = u.searchParams.get('src');

          if (src && isExtension) {
            const response = await sendRuntimeMessage({ action: 'fetchPdf', url: src });
            if (response?.success && response.data) {
              sourceBytes = new Uint8Array(response.data);
            }
          }
        }

        if (!sourceBytes || sourceBytes.length === 0) {
          throw new Error('No PDF data available to save');
        }
        const doc = await PDFLib.PDFDocument.load(sourceBytes);
        doc.setModificationDate?.(new Date());

        const N = PDFLib.PDFName, S = PDFLib.PDFString, Num = PDFLib.PDFNumber;

        const fontCache = {};
        // Purpose: Ensures a font is embedded in the PDF document, with caching
        const ensureFont = async (name) => {
          if (fontCache[name]) return fontCache[name];
          const f = await doc.embedFont(PDFLib.StandardFonts[name]);
          fontCache[name] = f;
          return f;
        };

        // Purpose: Gets or creates the Annots array for a PDF page
        const getAnnotsArray = (page) => {
          let arr = page.node.lookup(N.of('Annots'));
          if (!arr) {
            arr = doc.context.obj([]);
            page.node.set(N.of('Annots'), arr);
          }
          return arr;
        };

        // Purpose: Adds a Text annotation (sticky note) to a PDF page
        const addTextAnnot = (page, x, y, w, h, contents, author) => {
          const rect = doc.context.obj([Num.of(x), Num.of(y), Num.of(x + w), Num.of(y + h)]);
          const annot = doc.context.obj({
            Type: N.of('Annot'),
            Subtype: N.of('Text'),
            Rect: rect,
            Contents: S.of(contents || ''),
            T: S.of(author || ''),
            C: doc.context.obj([Num.of(1), Num.of(0.85), Num.of(0.35)]),
            Name: N.of('Comment'),
            F: Num.of(4)
          });
          const ref = doc.context.register(annot);
          const arr = getAnnotsArray(page);
          arr.push(ref);
          return ref;
        };

        // Purpose: Adds a reply annotation to an existing comment thread
        const addReplyAnnot = (page, parentRef, x, y, w, h, contents, author) => {
          const rect = doc.context.obj([Num.of(x), Num.of(y), Num.of(x + w), Num.of(y + h)]);
          const annot = doc.context.obj({
            Type: N.of('Annot'),
            Subtype: N.of('Text'),
            Rect: rect,
            Contents: S.of(contents || ''),
            T: S.of(author || ''),
            IRT: parentRef,
            RT: N.of('R'),
            C: doc.context.obj([Num.of(1), Num.of(0.85), Num.of(0.35)]),
            Name: N.of('Comment'),
            F: Num.of(4)
          });
          const ref = doc.context.register(annot);
          const arr = getAnnotsArray(page);
          arr.push(ref);
          return ref;
        };

        const pagesLib = doc.getPages();

        // Purpose: Applies PDF form field values from DOM state to the PDF document
        async function applyFormValues(pdfLibDoc) {
          if (!pdfDoc?.annotationStorage || !pdfLibDoc?.getForm) return;
          let form;
          try {
            form = pdfLibDoc.getForm();
          } catch (err) {
            console.warn('Form access failed:', err);
            return;
          }
          if (!form) return;
          let fieldObjects = null;
          try {
            fieldObjects = await pdfDoc.getFieldObjects?.();
          } catch (err) {
            console.warn('Reading form field metadata failed:', err);
          }
          if (!fieldObjects) return;
          const pdfFields = form.getFields();
          if (!pdfFields?.length) return;
          const fieldMap = new Map(pdfFields.map(f => [f.getName(), f]));
          const domStateCache = new Map();
          // Purpose: Gets cached DOM state for a widget ID
          const getDomState = (id) => {
            if (!id) return null;
            if (domStateCache.has(id)) return domStateCache.get(id);
            const state = readWidgetDomState(id);
            domStateCache.set(id, state);
            return state;
          };
          let storage = null;
          try {
            storage = pdfDoc.annotationStorage?.getAll?.();
          } catch (err) {
            console.warn('Reading annotation storage failed:', err);
          }
          const storageLookup = storage && typeof storage === 'object' ? storage : {};
          for (const [name, widgets] of Object.entries(fieldObjects)) {
            const field = fieldMap.get(name);
            if (!field) continue;
            const widgetArray = Array.isArray(widgets) ? widgets : [widgets];
            let value = widgetArray.find(w => w && w.value !== undefined)?.value;
            let storageEntry = null;
            let domState = null;
            for (const widget of widgetArray) {
              const entry = storageLookup?.[widget.id];
              if (entry !== undefined) {
                storageEntry = entry;
                break;
              }
              if (!domState) {
                domState = getDomState(widget.id);
              }
            }
            if (!domState) {
              for (const widget of widgetArray) {
                domState = getDomState(widget.id);
                if (domState) break;
              }
            }
            if (storageEntry) {
              if (storageEntry.value !== undefined) value = storageEntry.value;
              else if (storageEntry.valueAsString !== undefined) value = storageEntry.valueAsString;
            }
            try {
              const ctor = field.constructor?.name;
              // Prefer storage entry over static widget default
              const entry = storageEntry || {};
              const exportVal = widgetArray[0]?.exportValue || 'Yes';

              // Use method detection instead of constructor names since pdf-lib may be minified
              if (typeof field.check === 'function' && typeof field.uncheck === 'function') {
                // This is a checkbox
                // pdf.js may store {checked:true}, {value:true}, or {valueAsString:'Yes'|'Off'}
                const vStr = entry.valueAsString ?? (typeof entry.value === 'string' ? entry.value : null);
                let isOn =
                  entry.checked === true ||
                  entry.value === true ||
                  vStr === exportVal || vStr === 'Yes' || vStr === 'On' ||
                  value === true || value === exportVal || value === 'Yes' || value === 'On';
                if (domState?.checked === true) isOn = true;
                if (domState?.checked === false) isOn = false;
                if (typeof domState?.value === 'string') {
                  const domStr = domState.value;
                  if (domStr === exportVal || domStr === 'Yes' || domStr === 'On') {
                    isOn = true;
                  } else if (domStr === 'Off' || domStr === 'No') {
                    isOn = false;
                  }
                }
                if (isOn) field.check(); else field.uncheck();
              } else if (typeof field.select === 'function') {
                // This is a dropdown, option list, or radio group
                const domVal = domState?.value;
                const v = domVal ?? entry.value ?? entry.valueAsString ?? value;
                if (Array.isArray(v)) {
                  field.select(...v.map(x => String(x)));
                } else if (typeof v === 'string') {
                  field.select(v);
                } else if (v != null) {
                  field.select(String(v));
                }
              } else if (typeof field.setText === 'function') {
                // This is a text field
                const domValue = domState?.value;
                const v = (typeof domValue === 'string' ? domValue : null)
                  ?? entry.valueAsString ?? entry.value ?? value ?? '';
                field.setText(v != null ? String(v) : '');
              }
            } catch (err) {
               console.warn('Failed to apply form value for field', name, err);
            }
          }

          try {
            const helvetica = await ensureFont('Helvetica');
            form.updateFieldAppearances(helvetica);
          } catch (err) {
            console.warn('Failed to refresh form appearances', err);
          }
        }

        commitPdfJsFormEdits();
        await applyFormValues(doc);

        // Process deleted PDF threads
        const uniqueDeletes = new Map();
        for (const del of deletedPdfThreads) {
          if (!del) continue;
          const rect = clonePdfRect(del.rect);
          const key = rect
            ? `${del.page}-${Math.round(rect.left)}-${Math.round(rect.top)}-${Math.round(rect.right)}-${Math.round(rect.bottom)}`
            : `${del.page}-${Math.round(del.x)}-${Math.round(del.y)}`;
          uniqueDeletes.set(key, {
            page: del.page,
            x: Number(del.x),
            y: Number(del.y),
            rect
          });
        }

        for (const del of uniqueDeletes.values()) {
          try {
            const pIndex = parseInt(del.page, 10) - 1;
            if (pIndex < 0 || pIndex >= pagesLib.length) continue;

            const page = pagesLib[pIndex];
            const { height: ph } = page.getSize();
            const annotsArrayRef = page.node.lookup(N.of('Annots'));
            if (!annotsArrayRef) continue;
            const annotsArray = doc.context.lookup(annotsArrayRef);
            if (!annotsArray || !annotsArray.asArray) continue;
            const arr = annotsArray.asArray();
            if (!arr || !arr.length) continue;

            const target = del.rect
              ? { rect: del.rect }
              : { x: Number(del.x), y: ph - Number(del.y) };

            const rootRefToDel = findNearestTextAnnotRef(doc, annotsArray, target, 6);

            if (rootRefToDel) {
              const refsToKeep = [];
              const refsToDel = new Set([rootRefToDel]);

              // Get root annotation and check for associated Popup
              const rootDict = doc.context.lookup(rootRefToDel);
              const rootPopup = rootDict?.get(N.of('Popup'));

              // If root has a Popup annotation, mark it for deletion too
              if (rootPopup) {
                refsToDel.add(rootPopup);
              }

              // Find all replies to that root and their associated Popups
              for (const ref of arr) {
                if (ref === rootRefToDel) continue; // Already in del set
                if (refsToDel.has(ref)) continue; // Already marked for deletion (e.g., popup)

                const dict = doc.context.lookup(ref);
                const irt = dict?.get(N.of('IRT'));
                const popup = dict?.get(N.of('Popup'));

                if (irt === rootRefToDel) {
                  refsToDel.add(ref); // Delete replies too

                  // Also delete the reply's Popup if it has one
                  if (popup) {
                    refsToDel.add(popup);
                  }
                } else {
                  refsToKeep.push(ref);
                }
              }

              // If any refs were marked for deletion, rebuild the Annots array
              if (refsToDel.size > 0) {
                const newAnnotsArray = doc.context.obj(refsToKeep);
                page.node.set(N.of('Annots'), newAnnotsArray);
              }
            }

          } catch (err) {
            console.warn('Failed to delete PDF annotation:', err);
          }
        }

        for (const key in annotations) {
          const list = annotations[key];
          if (!list || !list.length) continue;

          const pIndex = parseInt(key, 10) - 1;
          const page = pagesLib[pIndex];
          const { height: ph } = page.getSize();

          for (const a of list) {
            if (a.type === 'text' && (a.content || '').trim()) {
              const fKey = fontKeyFor(a.styles?.fontFamily, a.styles?.fontWeight, a.styles?.fontStyle);
              const font = await ensureFont(fKey);
              const size = parseInt(a.styles?.fontSize || '12', 10);
              const col = toRgb(a.styles?.color || '#000000');

              const maxW = Math.max(24, Math.floor((a.boxWpt || a.boxW || 240)));
              const lines = wrapLines(a.content, font, size, maxW);
              const lh = size * 1.2;

              let y = ph - a.y - size;
              for (const line of lines) {
                page.drawText(line, { x: a.x, y, size, font, color: PDFLib.rgb(col.r, col.g, col.b) });
                y -= lh;
              }
            } else if (a.type === 'signature' && a.dataUrl) {
              const img = await doc.embedPng(a.dataUrl);
              const w = a.w || 200, h = a.h || 80;
              page.drawImage(img, { x: a.x, y: ph - a.y - h, width: w, height: h });
            } else if (a.type === 'highlight' && Array.isArray(a.rects)) {
              for (const rect of a.rects) {
                const w = rect.w || 0;
                const h = rect.h || 0;
                if (w <= 0 || h <= 0) continue;
                const y = ph - rect.y - h;
                page.drawRectangle({
                  x: rect.x,
                  y,
                  width: w,
                  height: h,
                  color: PDFLib.rgb(1, 0.94, 0.46),
                  opacity: 0.35,
                  borderOpacity: 0
                });
              }
            } else if (a.type === 'strike' && Array.isArray(a.rects)) {
              for (const rect of a.rects) {
                const w = rect.w || 0;
                const h = rect.h || 0;
                if (w <= 0) continue;
                const y = ph - rect.y - (h / 2);
                page.drawLine({
                  start: { x: rect.x, y },
                  end: { x: rect.x + w, y },
                  thickness: 2,
                  color: PDFLib.rgb(0.86, 0.15, 0.15)
                });
              }
            } else if (a.type === 'comment' && (a.thread?.length || 0) > 0) {
              const rectInfo = clonePdfRect(a.pdfRect);
              const estimatedHeight = rectInfo ? Math.max(8, rectInfo.top - rectInfo.bottom) : 24;
              const rootY = rectInfo ? rectInfo.bottom : ph - a.y - 24;
              const rootTarget = rectInfo ? { rect: rectInfo } : { x: a.x, y: ph - a.y };
              const rootX = rectInfo ? rectInfo.left : a.x;
              let rootRef = null;

              const annotsArray = getAnnotsArray(page);

              if (a.origin === 'pdf') {
                rootRef = findNearestTextAnnotRef(doc, annotsArray, rootTarget, 6) || null;
                if (!rootRef) {
                  console.warn('Skipping reply export for comment without original thread', {
                    page: a.page,
                    x: rootX,
                    y: rootY
                  });
                  continue;
                }
                const start = Math.max((a._importedCount | 0), 1);
                for (let i = start; i < a.thread.length; i++) {
                  const r = a.thread[i];
                  addReplyAnnot(page, rootRef,
                    rootX + 6 * i, rootY - 6 * i, 24, 24,
                    String(r.text || ''), String(r.author || userName || 'User'));
                }
              } else {
                const root = a.thread[0];
                rootRef = addTextAnnot(page, rootX, rootY, 24, Math.max(24, estimatedHeight),
                                       String(root.text||''), String(root.author || userName || 'User'));
                for (let i = 1; i < a.thread.length; i++) {
                  const r = a.thread[i];
                   addReplyAnnot(page, rootRef,
                    rootX + 6*i, rootY - 6*i, 24, 24,
                    String(r.text||''), String(r.author || userName || 'User'));
                }
              }
            }
          }
        }

        const out = await doc.save();
        const bytes = out instanceof Uint8Array ? out : new Uint8Array(out);
        const stable = bytes.slice();

        pdfBytes = stable;
        originalPdfBytes = stable.slice();

        const blob = new Blob([stable], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = currentPdfFilename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      } catch (err) {
        alert('Save failed: ' + err.message);
        console.error(err);
      }
    };

    if (identityBtn) {
      identityBtn.onclick = () => {
        queuedTool = null;
        openIdentityModal();
      };
    }
    if (textTool) {
      textTool.onclick = () => setTool('textOnce');
    }
    if (commentTool) {
      commentTool.onclick = () => {
        if (!userName) {
          queueToolAfterIdentity('commentOnce');
        } else {
          setTool('commentOnce');
        }
      };
    }
    if (signatureTool) {
      signatureTool.onclick = () => {
        if (!signatureDataUrl) {
          queueToolAfterIdentity('signatureOnce');
        } else {
          setTool('signatureOnce');
        }
      };
    }
    if (selectTextTool) {
      selectTextTool.onclick = () => {
        setTool(currentTool === 'selectText' ? 'select' : 'selectText');
      };
    }

    // Purpose: Queues a tool to activate after identity modal is saved
    function queueToolAfterIdentity(toolName) {
      queuedTool = toolName;
      openIdentityModal();
    }

    // Purpose: Opens the identity modal for name and signature input
    function openIdentityModal() {
      identityModal.classList.remove('hidden');
      setTool('select');
      identityHasInk = !!signatureDataUrl;
      identityCtx.clearRect(0, 0, identitySignatureCanvas.width, identitySignatureCanvas.height);
      identityName.value = userName;

      if (signatureDataUrl) {
        const img = new Image();
        img.onload = () => {
          identityCtx.clearRect(0, 0, identitySignatureCanvas.width, identitySignatureCanvas.height);
          identityCtx.drawImage(img, 0, 0, identitySignatureCanvas.width, identitySignatureCanvas.height);
          identityHasInk = true;
        };
        img.src = signatureDataUrl;
      }
      requestAnimationFrame(() => identityName.focus());
    }

    // Purpose: Closes the identity modal and optionally activates queued tool
    function closeIdentityModal(applyQueuedTool = false) {
      identityModal.classList.add('hidden');
      const pending = queuedTool;
      queuedTool = null;
      if (applyQueuedTool) {
        if (pending === 'signatureOnce' && signatureDataUrl) {
          setTool('signatureOnce');
          return;
        }
        if (pending === 'commentOnce' && userName) {
          setTool('commentOnce');
          return;
        }
      }
      setTool('select');
    }

    if (helpBtn) helpBtn.onclick = () =>  { helpModal.classList.remove('hidden'); }
    if (helpClose) helpClose.onclick = () => helpModal.classList.add('hidden');
    if (helpModal) {
      helpModal.addEventListener('click', (e) => {
        if (e.target === helpModal) helpModal.classList.add('hidden');
      });
    }

    // Presentation mode
    let presentationMode = false;
    let prePresScale = null;
    let prePresPage = null;

    function presentationNextPage() {
      if (!pdfDoc || !presentationMode) return;
      if (currentPageIndex < pdfDoc.numPages - 1) {
        currentPageIndex++;
        showPresentationPage();
      }
    }

    function presentationPrevPage() {
      if (!pdfDoc || !presentationMode) return;
      if (currentPageIndex > 0) {
        currentPageIndex--;
        showPresentationPage();
      }
    }

    function showPresentationPage() {
      if (!pdfDoc || !presentationMode) return;

      // Remove active class from all pages
      document.querySelectorAll('.page.presentation-active').forEach(el => {
        el.classList.remove('presentation-active');
      });

      const page = pages[currentPageIndex];
      if (!page || !page.baseH) {
        // Page not loaded yet, render it
        renderWindowAroundCurrent();
        // Try again after render
        setTimeout(() => showPresentationPage(), 50);
        return;
      }

      // Calculate scale to fit page to viewport
      const viewportHeight = window.innerHeight;
      const viewportWidth = window.innerWidth;
      const pageAspect = page.baseW / page.baseH;
      const viewportAspect = viewportWidth / viewportHeight;

      let newScale;
      if (pageAspect > viewportAspect) {
        // Page is wider, fit to width
        newScale = (viewportWidth * 0.98) / page.baseW;
      } else {
        // Page is taller, fit to height
        newScale = (viewportHeight * 0.98) / page.baseH;
      }

      currentScale = newScale;
      renderWindowAroundCurrent();

      // Add active class to current page
      const pageEl = page.canvas?.parentElement;
      if (pageEl) {
        pageEl.classList.add('presentation-active');
      }
    }

    function handlePresentationClick(e) {
      if (!presentationMode) return;
      // Don't advance if clicking on a link
      if (e.target.closest('a')) return;
      presentationNextPage();
    }

    function handlePresentationKeydown(e) {
      if (!presentationMode) return;

      switch (e.key) {
        case 'ArrowRight':
        case 'ArrowDown':
        case ' ':
        case 'PageDown':
          e.preventDefault();
          presentationNextPage();
          break;
        case 'ArrowLeft':
        case 'ArrowUp':
        case 'PageUp':
          e.preventDefault();
          presentationPrevPage();
          break;
        case 'Home':
          e.preventDefault();
          currentPageIndex = 0;
          showPresentationPage();
          break;
        case 'End':
          e.preventDefault();
          if (pdfDoc) currentPageIndex = pdfDoc.numPages - 1;
          showPresentationPage();
          break;
      }
    }

    function handlePresentationWheel(e) {
      if (!presentationMode) return;
      e.preventDefault();
      if (e.deltaY > 0) {
        presentationNextPage();
      } else if (e.deltaY < 0) {
        presentationPrevPage();
      }
    }

    function enterPresentationMode() {
      if (presentationMode) return;
      presentationMode = true;

      // Save current state
      prePresScale = currentScale;
      prePresPage = currentPageIndex;

      // Add presentation class to body
      document.body.classList.add('presentation-mode');

      // Add event listeners for presentation navigation
      document.addEventListener('click', handlePresentationClick);
      document.addEventListener('keydown', handlePresentationKeydown, true);
      document.addEventListener('wheel', handlePresentationWheel, { passive: false });

      // Always start from the first page
      currentPageIndex = 0;

      // Request fullscreen
      const docEl = document.documentElement;
      if (docEl.requestFullscreen) {
        docEl.requestFullscreen();
      } else if (docEl.webkitRequestFullscreen) {
        docEl.webkitRequestFullscreen();
      }

      // Show current page fitted to screen
      setTimeout(() => showPresentationPage(), 100);
    }

    function exitPresentationMode() {
      if (!presentationMode) return;
      presentationMode = false;

      document.body.classList.remove('presentation-mode');

      // Remove active class from all pages
      document.querySelectorAll('.page.presentation-active').forEach(el => {
        el.classList.remove('presentation-active');
      });

      // Remove event listeners
      document.removeEventListener('click', handlePresentationClick);
      document.removeEventListener('keydown', handlePresentationKeydown, true);
      document.removeEventListener('wheel', handlePresentationWheel);

      // Exit fullscreen if still in it
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        if (document.exitFullscreen) {
          document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
      }

      // Restore previous scale
      if (prePresScale !== null) {
        currentScale = prePresScale;
        renderWindowAroundCurrent();
      }
    }

    // Listen for fullscreen changes to exit presentation mode
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && presentationMode) {
        exitPresentationMode();
      }
    });
    document.addEventListener('webkitfullscreenchange', () => {
      if (!document.webkitFullscreenElement && presentationMode) {
        exitPresentationMode();
      }
    });

    // Handle window resize in presentation mode
    window.addEventListener('resize', () => {
      if (presentationMode) {
        showPresentationPage();
      }
    });

    if (presentBtn) {
      presentBtn.onclick = () => {
        if (presentationMode) {
          exitPresentationMode();
        } else {
          enterPresentationMode();
        }
      };
    }

    searchInput.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const query = (searchInput.value || '').trim().toLowerCase();
        if (!searchDirty && query && query === lastSearchQuery && searchResults.length) {
          currentMatchIndex = (currentMatchIndex + 1) % searchResults.length;
          updateActiveHighlight();
        } else {
          await performSearch();
        }
      } else if (e.key === 'Escape') {
        clearSearch();
      }
    });

    searchNextBtn.onclick = () => {
      if (!searchResults.length) return;
      currentMatchIndex = (currentMatchIndex + 1) % searchResults.length;
      updateActiveHighlight();
    };

    searchPrevBtn.onclick = () => {
      if (!searchResults.length) return;
      currentMatchIndex = (currentMatchIndex - 1 + searchResults.length) % searchResults.length;
      updateActiveHighlight();
    };

    // Purpose: Attaches click event handlers to page layer for annotation tools
    function attachLayerEvents(layer, pageNum) {
      layer.addEventListener('click', (e) => {
        if (e.target !== layer) return;

        const rect = layer.getBoundingClientRect();
        const x = (e.clientX - rect.left) / currentScale;
        const y = (e.clientY - rect.top) / currentScale;

        if (currentTool === 'textOnce') {
          const anno = {
            id: nextAnnoId++,
            type: 'text',
            page: pageNum,
            x,
            y,
            content: '',
            styles: {
              fontFamily: 'Helvetica',
              fontSize: '12',
              fontWeight: 'normal',
              fontStyle: 'normal',
              color: '#000000'
            },
            boxWpt: 200
          };
          addAnnotationElement(layer, pageNum, anno, { addToState: true, focus: true });
          setTool('select');
        } else if (currentTool === 'commentOnce') {
          const anno = {
            id: nextAnnoId++,
            type: 'comment',
            page: pageNum,
            x,
            y,
            thread: [],
            origin: 'user'
          };
          addAnnotationElement(layer, pageNum, anno, { addToState: true });
          openCommentUI(pageNum, anno);
          setTool('select');
        } else if (currentTool === 'signatureOnce' && signatureDataUrl) {
          const anno = {
            id: nextAnnoId++,
            type: 'signature',
            page: pageNum,
            x,
            y,
            w: 200,
            h: 80,
            dataUrl: signatureDataUrl
          };
          addAnnotationElement(layer, pageNum, anno, { addToState: true });
          setTool('select');
        }
      });
    }

    // Purpose: Resolves which page element contains a text selection range
    function resolvePageElement(range, rect) {
      const midX = rect.left + rect.width / 2;
      const midY = rect.top + rect.height / 2;
      let elAtPoint = document.elementFromPoint(midX, midY);
      if (elAtPoint?.closest) {
        const page = elAtPoint.closest('.page');
        if (page) return page;
      }
      const container = range.commonAncestorContainer;
      if (container instanceof Element && container.closest) {
        const page = container.closest('.page');
        if (page) return page;
      }
      if (container?.parentElement?.closest) {
        return container.parentElement.closest('.page');
      }
      return null;
    }

    // Purpose: Collects all selection rectangles grouped by page number
    function collectSelectionRects() {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) return null;
      const map = new Map();
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        const clientRects = range.getClientRects();
        for (const rect of clientRects) {
          if (!rect || rect.width <= 0 || rect.height <= 0) continue;
          const pageEl = resolvePageElement(range, rect);
          if (!pageEl) continue;
          const pageNum = parseInt(pageEl.dataset.page, 10);
          if (!Number.isFinite(pageNum)) continue;
          const pageRect = pageEl.getBoundingClientRect();
          const x = (rect.left - pageRect.left) / currentScale;
          const y = (rect.top - pageRect.top) / currentScale;
          const w = rect.width / currentScale;
          const h = rect.height / currentScale;
          if (w <= 0 || h <= 0) continue;
          const list = map.get(pageNum) || [];
          list.push({ x, y, w, h });
          map.set(pageNum, list);
        }
      }
      return map.size ? map : null;
    }

    // Purpose: Creates highlight or strikethrough annotation from text selection
    function applyMarkupFromSelection(type) {
      if (!pdfDoc) return false;
      const rectMap = collectSelectionRects();
      if (!rectMap) return false;
      let createdEl = null;
      for (const [pageNum, rects] of rectMap.entries()) {
        if (!rects.length) continue;
        const key = String(pageNum);
        const slot = ensurePageSlot(pageNum);
        const canvasW = slot?.canvas?.width ? slot.canvas.width / (dpr || 1) : 0;
        const canvasH = slot?.canvas?.height ? slot.canvas.height / (dpr || 1) : 0;
        const maxW = slot?.baseW || canvasW || mainEl.clientWidth || 0;
        const maxH = slot?.baseH || canvasH || mainEl.clientHeight || 0;
        const normalized = [];
        for (const r of rects) {
          const x = clamp(r.x, 0, maxW);
          const y = clamp(r.y, 0, maxH);
          const maxWidth = Math.max(0, maxW - x);
          const maxHeight = Math.max(0, maxH - y);
          if (maxWidth <= 0 || maxHeight <= 0) continue;
          const w = clamp(r.w, 0.1, maxWidth);
          const h = clamp(r.h, 0.1, maxHeight);
          normalized.push({ x, y, w, h });
        }
        if (!normalized.length) continue;
        const anno = {
          id: nextAnnoId++,
          type,
          page: pageNum,
          rects: normalized
        };
        if (!annotations[key]) annotations[key] = [];
        annotations[key].push(anno);
        const el = addAnnotationElement(slot.layer, pageNum, anno, { addToState: false });
        if (el) createdEl = el;
      }
      const selection = window.getSelection();
      if (selection) selection.removeAllRanges();
      if (createdEl) {
        setSelectedAnnotation(createdEl);
        return true;
      }
      return false;
    }

    // Purpose: Creates and adds an annotation element to the page layer
    function addAnnotationElement(layer, pageNum, anno, opts) {
      const { addToState = false, focus = false } = opts || {};
      const key = String(pageNum);
      anno.page = pageNum;

      if (addToState) {
        if (!annotations[key]) annotations[key] = [];
        annotations[key].push(anno);
      }

      if (anno.type === 'text') {
        const div = document.createElement('div');
        div.className = 'text-anno';
        div.contentEditable = true;
        div.dataset.id = anno.id;
        div.dataset.page = key;
        div._anno = anno;

        div.style.left = anno.x + 'px';
        div.style.top = anno.y + 'px';
        div.style.minWidth = '120px';
        div.style.minHeight = '24px';
        div.style.width = (anno.boxWpt || 200) + 'px';

        div.style.fontFamily = anno.styles.fontFamily;
        div.style.fontSize = (parseInt(anno.styles.fontSize, 10) || 12) + 'px';
        div.style.fontWeight = anno.styles.fontWeight;
        div.style.fontStyle = anno.styles.fontStyle;
        div.style.color = anno.styles.color || '#000';

        div.textContent = anno.content || '';

        div.addEventListener('input', () => {
          anno.content = div.textContent;
          const w = div.getBoundingClientRect().width / currentScale;
          anno.boxWpt = Math.max(120, Math.min(800, w));
          if (document.activeElement === div) {
            showTextToolbar(div, anno);
            positionTextToolbar(div);
          }
        });
        div.addEventListener('focus', () => {
          setSelectedAnnotation(div);
          showTextToolbar(div, anno);
        });
        div.addEventListener('click', () => {
          if (document.activeElement !== div) div.focus();
          setSelectedAnnotation(div);
          showTextToolbar(div, anno);
        });
        div.addEventListener('blur', () => {
          if (selectedAnnoEl === div) setSelectedAnnotation(null);
          if (!div.textContent.trim()) {
            removeAnnotationElement(div, anno);
          }
        });

        makeDraggable(div, anno, layer, false);
        layer.appendChild(div);
        if (focus) {
          div.focus();
          showTextToolbar(div, anno);
        }
        return div;
      } else if (anno.type === 'comment') {
        normalizeCommentAnnotation(anno);
        const pin = document.createElement('button');
        pin.type = 'button';
        pin.className = 'comment-pin';
        pin.innerHTML = '<img src="icons/comment-dots.svg" class="icon-svg" alt="">';
        pin.dataset.id = anno.id;
        pin.dataset.page = key;
        pin._anno = anno;

        pin.onclick = (ev) => {
          ev.stopPropagation();
          openCommentUI(pageNum, anno);
        };
        layer.appendChild(pin);
        const pinHalf = (pin.offsetWidth || PIN_SIZE) / 2;
        pin.style.left = (anno.x - pinHalf) + 'px';
        pin.style.top = (anno.y - pinHalf) + 'px';
        makeDraggable(pin, anno, layer, true);
        return pin;
      } else if (anno.type === 'signature') {
        const box = document.createElement('div');
        box.className = 'sig-anno';
        box.dataset.id = anno.id;
        box.dataset.page = key;
        box._anno = anno;

        box.style.left = anno.x + 'px';
        box.style.top = anno.y + 'px';

        const w = parseFloat(anno.w) || 200, h = parseFloat(anno.h) || 80;
        anno.w = w;
        anno.h = h;
        box.style.width = w + 'px';
        box.style.height = h + 'px';

        const img = document.createElement('img');
        img.src = anno.dataUrl;
        img.draggable = false;
        box.appendChild(img);

        const handle = document.createElement('div');
        handle.className = 'resize-handle';
        box.appendChild(handle);

        box.addEventListener('mousedown', () => {
          setSelectedAnnotation(box);
        });

        makeDraggable(box, anno, layer, false);
        makeResizable(box, handle, anno);

        layer.appendChild(box);
        return box;
      } else if (anno.type === 'highlight' || anno.type === 'strike') {
        const rects = Array.isArray(anno.rects) ? anno.rects : [];
        if (!rects.length) return null;
        const slot = pages[pageNum - 1] || ensurePageSlot(pageNum);
        const group = document.createElement('div');
        group.className = `markup-anno ${anno.type}-group`;
        group.dataset.id = anno.id;
        group.dataset.page = key;
        group._anno = anno;
        const canvasW = slot?.canvas?.width ? slot.canvas.width / (dpr || 1) : 0;
        const canvasH = slot?.canvas?.height ? slot.canvas.height / (dpr || 1) : 0;
        const baseW = slot?.baseW || canvasW || layer.offsetWidth || 0;
        const baseH = slot?.baseH || canvasH || layer.offsetHeight || 0;
        group.style.left = '0';
        group.style.top = '0';
        group.style.width = `${baseW}px`;
        group.style.height = `${baseH}px`;
        rects.forEach((rect, idx) => {
          const seg = document.createElement('div');
          seg.className = anno.type === 'highlight' ? 'highlight-anno' : 'strike-anno';
          seg.style.position = 'absolute';
          seg.style.left = `${rect.x}px`;
          seg.style.top = `${rect.y}px`;
          seg.style.width = `${rect.w}px`;
          seg.style.height = `${rect.h}px`;
          seg.dataset.segment = String(idx);
          seg.addEventListener('click', (ev) => {
            ev.stopPropagation();
            setSelectedAnnotation(group);
          });
          group.appendChild(seg);
        });
        group.addEventListener('click', (ev) => {
          ev.stopPropagation();
          setSelectedAnnotation(group);
        });
        layer.appendChild(group);
        return group;
      }
      return null;
    }

    // Purpose: Removes an annotation from the state object
    function removeAnnotationFromState(anno) {
      const key = String(anno.page);
      const list = annotations[key];
      if (!Array.isArray(list)) return;
      const i = list.indexOf(anno);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) delete annotations[key];
    }

    // Purpose: Removes an annotation element from DOM and state
    function removeAnnotationElement(el, anno) {
      if (!el) return;
      // If this was an imported PDF comment, remember to delete the original thread on save
      if (anno?.type === 'comment' && anno.origin === 'pdf') {
        markPdfThreadForDeletion(anno);
      }
      if (anno) removeAnnotationFromState(anno);
      if (el.parentElement) el.parentElement.removeChild(el);
      if (selectedAnnoEl === el) setSelectedAnnotation(null);
      if (anno?.type === 'text') hideTextToolbar();
      if (anno?.type === 'comment' && openCommentTarget && openCommentTarget.anno === anno) closeCommentUI();
    }

    // Purpose: Makes an annotation element draggable on the page
    function makeDraggable(el, anno, layer, isPin) {
      const isText = el.classList.contains('text-anno');
      const isSignature = el.classList.contains('sig-anno');

      let dragging = false, dragCandidate = false, sx = 0, sy = 0, origL = 0, origT = 0;

      const pinHalf = isPin ? (el.offsetWidth / 2 || 11) : 0;
      // Purpose: Applies new position to element and updates annotation coordinates
      const apply = (L, T) => {
        el.style.left = `${L}px`;
        el.style.top = `${T}px`;
        if (isPin) {
          anno.x = L + pinHalf;
          anno.y = T + pinHalf;
        } else {
          anno.x = L;
          anno.y = T;
        }
        if (isText && textToolbarTarget === el) positionTextToolbar(el);
      };

      el.addEventListener('mousedown', (e) => {
        if (e.button && e.button !== 0) return;

        if (isText) {
          dragCandidate = true;
          sx = e.clientX;
          sy = e.clientY;
          origL = parseFloat(el.style.left) || 0;
          origT = parseFloat(el.style.top) || 0;
          return;
        }

        if (!isSignature && !isPin && e.target !== el) return;

        dragging = true;
        sx = e.clientX;
        sy = e.clientY;
        origL = parseFloat(el.style.left) || 0;
        origT = parseFloat(el.style.top) || 0;
        e.preventDefault();
        if (isText) hideTextToolbar();
      });

      window.addEventListener('mousemove', (e) => {
        if (isText) {
          if (!dragCandidate) return;
          const dx = (e.clientX - sx) / currentScale, dy = (e.clientY - sy) / currentScale;
          if (!dragging) {
            if (Math.abs(dx) <= 2 && Math.abs(dy) <= 2) return;
            dragging = true;
            hideTextToolbar();
          }
          e.preventDefault();
          apply(origL + dx, origT + dy);
          return;
        }
        if (!dragging) return;
        const dx = (e.clientX - sx) / currentScale, dy = (e.clientY - sy) / currentScale;
        e.preventDefault();
        apply(origL + dx, origT + dy);
      });

      window.addEventListener('mouseup', () => {
        if (dragging || dragCandidate) {
          dragging = false;
          dragCandidate = false;
        }
      });
    }

    // Purpose: Makes a signature annotation resizable via drag handle
    function makeResizable(el, handle, anno) {
      if (!handle) return;
      const MIN_W = 60, MIN_H = 24;
      let resizing = false, startX = 0, startY = 0, startW = 0, startH = 0;

      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        resizing = true;
        startX = e.clientX;
        startY = e.clientY;
        startW = parseFloat(el.style.width) || anno.w || 200;
        startH = parseFloat(el.style.height) || anno.h || 80;
        setSelectedAnnotation(el);
      });
      window.addEventListener('mousemove', (e) => {
        if (!resizing) return;
        const dw = (e.clientX - startX) / currentScale, dh = (e.clientY - startY) / currentScale;
        const nw = Math.max(MIN_W, startW + dw), nh = Math.max(MIN_H, startH + dh);
        el.style.width = `${nw}px`;
        el.style.height = `${nh}px`;
        anno.w = nw;
        anno.h = nh;
      });
      window.addEventListener('mouseup', () => {
        if (resizing) resizing = false;
      });
    }

    document.addEventListener('mousedown', (e) => {
      if (e.target.closest && (e.target.closest('.sig-anno') || e.target.closest('.text-anno') || e.target.closest('.comment-pin'))) return;
      if (selectedAnnoEl) setSelectedAnnotation(null);
    });

    // Purpose: Normalizes and validates a comment annotation thread structure
    function normalizeCommentAnnotation(anno) {
      if (!anno) return anno;
      if (!Array.isArray(anno.thread)) anno.thread = [];
      const normalized = [];
      let importedCount = 0;
      for (let idx = 0; idx < anno.thread.length; idx++) {
        const entry = anno.thread[idx];
        if (!entry) continue;
        const text = String(entry.text || '').trim();
        if (!text) continue;
        const author = entry.author || (idx === 0 ? (anno.author || userName || 'User') : userName || 'User');
        const time = entry.time || entry.date || entry.createdAt || entry.modified || '';
        const imported = !!entry.imported || (anno.origin === 'pdf' && idx < (anno._importedCount || anno.thread.length));
        if (imported) importedCount++;
        normalized.push({ author, text, time, imported });
      }
      anno.thread = normalized;
      anno._importedCount = importedCount;
      if (!anno.origin) {
        anno.origin = importedCount ? 'pdf' : 'user';
      } else if (anno.origin === 'pdf' && importedCount === 0) {
        anno.origin = 'user';
        delete anno.pdfRect;
      }
      return anno;
    }

    // Purpose: Renders a comment thread in the comment sidebar
    function renderCommentThread(anno) {
      if (!cs.thread) return;
      cs.thread.innerHTML = '';
      const thread = Array.isArray(anno.thread) ? anno.thread : [];
      thread.forEach((c, idx) => {
        const item = document.createElement('div');
        item.className = 'cs-item' + (idx > 0 ? ' reply' : '');
        item.innerHTML =
          `<div class="cs-author">${escapeHtml(c.author || 'User')}</div>
           <div class="cs-text">${escapeHtml(c.text || '')}</div>
           <div class="cs-time">${escapeHtml(c.time || '')}</div>`;
        const del = document.createElement('button');
        del.className = 'mini-btn cs-del';
        del.title = 'Delete';
        del.dataset.index = String(idx);
        del.textContent = '×';
        if (c.imported && idx === 0 && anno.origin === 'pdf') {
          del.setAttribute('aria-label', 'Delete imported comment');
        }
        item.prepend(del);
        cs.thread.appendChild(item);
      });
      if (cs.thread.scrollHeight) {
        cs.thread.scrollTop = cs.thread.scrollHeight;
      }
    }

    // Purpose: Opens the comment sidebar UI for a specific annotation
    function openCommentUI(pageNum, anno) {
      const normalized = normalizeCommentAnnotation(anno);
      openCommentTarget = { pageNum, anno: normalized };

      cs.panel.classList.add('open');
      updateIdentityDisplay();
      renderCommentThread(normalized);

      if (normalized.thread && normalized.thread.length) {
        cs.text.placeholder = 'Write a reply...';
        cs.post.textContent = 'Reply';
      } else {
        cs.text.placeholder = 'Write a comment...';
        cs.post.textContent = 'Post';
      }

      cs.text.focus();
    }

    // Purpose: Closes the comment sidebar and removes empty comments
    function closeCommentUI(){
      cs.panel.classList.remove('open');
      if (openCommentTarget) {
        const { anno } = openCommentTarget;
        const emptyThread = !anno.thread || anno.thread.every(m => !m.text || !m.text.trim());
        if (emptyThread) {
          const pinEl = pagesEl.querySelector(`.comment-pin[data-id="${anno.id}"]`);
          if (pinEl) removeAnnotationElement(pinEl, anno);
        }
      }
      openCommentTarget = null;
    }

    // Delete a single comment/reply. If the thread becomes empty, remove the pin.
    cs.thread.addEventListener('click', (e)=>{
      const btn = e.target.closest('.cs-del');
      if (!btn || !openCommentTarget) return;

      const i = parseInt(btn.dataset.index, 10);
      const { anno, pageNum } = openCommentTarget;

      if (Number.isInteger(i) && anno.thread && anno.thread[i]) {
        // Check if we are deleting an *imported* comment/reply
        if (anno.origin === 'pdf' && i < (anno._importedCount || 0)) {
          // Mark the root thread for deletion from the original PDF
          markPdfThreadForDeletion(anno);

          // Convert to a 'user' thread so it gets fully re-written on save
          anno.origin = 'user';
          anno._importedCount = 0;
          delete anno.pdfRect;
        }

        anno.thread.splice(i, 1);
        normalizeCommentAnnotation(anno);

        if (!anno.thread.length) {
          const pinEl = pagesEl.querySelector(`.comment-pin[data-id="${anno.id}"]`);
          if (pinEl) removeAnnotationElement(pinEl, anno); // This also adds to deletedPdfThreads
          closeCommentUI();
        } else {
          openCommentUI(pageNum, anno); // rebuild
        }
      }
    });

    cs.post.onclick = () => {
      if (!openCommentTarget) return;
      if (!userName) {
        openIdentityModal();
        return;
      }

      const text = (cs.text.value || '').trim();
      if (!text) return;

      const c = { author: userName, text, time: new Date().toLocaleString() };
      const { pageNum, anno } = openCommentTarget;

      if (!anno.thread) anno.thread = [];
      anno.thread.push(c);

      cs.text.value = '';
      openCommentUI(pageNum, anno);
    };
    cs.close && (cs.close.onclick = closeCommentUI);
    cs.hide.onclick = closeCommentUI;
    cs.identityBtn && (cs.identityBtn.onclick = () => {
      queuedTool = null;
      openIdentityModal();
    });

    document.addEventListener('click', (e) => {
      if (!cs.panel.classList.contains('open')) return;
      if (cs.panel.contains(e.target)) return;
      if (e.target.closest && e.target.closest('.comment-pin')) return;
      closeCommentUI();
    }, true);

    // Purpose: Computes scale needed to fit page width to a fraction of container
    async function computeWidthScale(fraction = 1) {
      if (!pdfDoc) return currentScale;
      const page = await pdfDoc.getPage(1);
      const vp = page.getViewport({ scale: 1 });
      const { width: containerWidth } = getMainContentSize();
      const target = containerWidth * fraction;
      if (target <= 0 || vp.width <= 0) return null;
      return clamp(target / vp.width, MIN_SCALE, MAX_SCALE);
    }

    // Purpose: Sets the current zoom scale and triggers re-render
    function setScale(s) {
      const next = clamp(s, MIN_SCALE, MAX_SCALE);
      if (!pdfDoc || next === currentScale) return;
      hideLinkPreview();
      const main = mainEl.getBoundingClientRect();
      const x = main.left + mainEl.clientWidth / 2;
      const y = main.top + mainEl.clientHeight / 2;
      const wrap = pageAtY(y);
      const before = wrap?.getBoundingClientRect();
      const fractionX = before ? clamp((x - before.left) / before.width, 0, 1) : 0;
      const fractionY = before ? clamp((y - before.top) / before.height, 0, 1) : 0;
      currentScale = next;
      for (const slot of pages) if (slot) sizePageSlot(slot);
      if (before && wrap) {
        const after = wrap.getBoundingClientRect();
        mainEl.scrollTop += after.top - before.top + fractionY * (after.height - before.height);
        mainEl.scrollLeft += after.left - before.left + fractionX * (after.width - before.width);
        currentPageIndex = Number(wrap.dataset.page) - 1;
      }
      updatePageInfo();
      void renderWindowAroundCurrent();
    }

    // Purpose: Zooms in to the next zoom step
    function performZoomIn() {
      const base = getBaseScale();
      const ratio = getRelativeScale();
      const i = snapIndexFromRelative(ratio);
      const next = ZOOM_STEPS[clamp(i + 1, 0, ZOOM_STEPS.length - 1)];
      setScale(base * next);
    }
    // Purpose: Zooms out to the previous zoom step
    function performZoomOut() {
      const base = getBaseScale();
      const ratio = getRelativeScale();
      const i = snapIndexFromRelative(ratio);
      const next = ZOOM_STEPS[clamp(i - 1, 0, ZOOM_STEPS.length - 1)];
      setScale(base * next);
    }
    // Purpose: Resets zoom to 100%
    function performZoomReset() {
      const base = getBaseScale();
      setScale(base);
    }
    if (zoomInBtn) zoomInBtn.onclick = () => performZoomIn();
    if (zoomOutBtn) zoomOutBtn.onclick = () => performZoomOut();

// Purpose: Fits the PDF to the available width of the container
async function fitToAvailableWidth(fraction = 1) {
  if (!pdfDoc) return;
  const scale = await computeWidthScale(fraction);
  if (!Number.isFinite(scale)) return;
  setScale(scale);
}
if (fitWidthBtn) fitWidthBtn.onclick = () => fitToAvailableWidth();

    // Purpose: Applies reader mode layout showing only the current page
    function applyReaderLayout() {
      document.body.classList.toggle('reader', readerMode);
      const pc = pdfDoc ? pdfDoc.numPages : 0;

      pagesEl.querySelectorAll('.page').forEach(w => {
        w.style.display = 'none';
      });
      if (!pdfDoc) return;

      if (!readerMode) {
        pagesEl.querySelectorAll('.page').forEach(w => {
          w.style.display = 'block';
        });
        return;
      }
      const p = clamp(currentPageIndex + 1, 1, pc);
      const wrap = pagesEl.querySelector(`.page[data-page="${p}"]`);
      if (wrap) wrap.style.display = 'block';
    }

    // Purpose: Requests fullscreen mode for reader view
    async function requestReaderFullscreen() {
      let lastError = null;
      // Purpose: Attempts to request fullscreen on a target element with fallbacks
      const tryRequest = async (target) => {
        if (!target) return false;
        const methods = [
          target.requestFullscreen,
          target.webkitRequestFullscreen,
          target.webkitRequestFullScreen,
          target.mozRequestFullScreen,
          target.msRequestFullscreen
        ];
        for (const fn of methods) {
          if (typeof fn !== 'function') continue;
          try {
            const result = fn.call(target, { navigationUI: 'hide' });
            if (result && typeof result.then === 'function') {
              await result;
            }
            return true;
          } catch (err) {
            lastError = err;
          }
        }
        return false;
      };

      const targets = [document.documentElement, document.body];
      for (const target of targets) {
        if (await tryRequest(target)) {
          return true;
        }
      }

      if (window.self !== window.top) {
        try {
          const parentDoc = window.parent?.document;
          if (parentDoc) {
            const parentTargets = [parentDoc.documentElement, parentDoc.body];
            for (const target of parentTargets) {
              if (await tryRequest(target)) {
                return true;
              }
            }
          }
        } catch (err) {
          lastError = err;
        }
      }

      if (lastError) {
        console.warn('Fullscreen request failed:', lastError);
      }
      return false;
    }

    // Purpose: Exits fullscreen mode when leaving reader view
    async function exitReaderFullscreen() {
      // Purpose: Attempts to exit fullscreen on a document with fallbacks
      const tryExit = async (doc) => {
        if (!doc) return false;
        if (doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || doc.msFullscreenElement) {
          const methods = [
            doc.exitFullscreen,
            doc.webkitExitFullscreen,
            doc.webkitCancelFullScreen,
            doc.mozCancelFullScreen,
            doc.msExitFullscreen
          ];
          for (const fn of methods) {
            if (typeof fn !== 'function') continue;
            try {
              const result = fn.call(doc);
              if (result && typeof result.then === 'function') {
                await result;
              }
              return true;
            } catch (err) {
              console.warn('Exit fullscreen failed:', err);
            }
          }
        }
        return false;
      };

      if (await tryExit(document)) {
        return true;
      }

      if (await tryExit(window.parent?.document)) {
        return true;
      }

      return false;
    }

    // Purpose: Toggles reader mode on/off with fullscreen
    async function toggleReader() {
      if (!pdfDoc) return;

      const entering = !readerMode;

      if (entering) {
        readerPrevScale = currentScale;
        readerMode = true;
        const fullscreenPromise = requestReaderFullscreen();
        const nextScale = await computeReaderFitScale();
        currentScale = nextScale;
        await renderAll();
        mainEl.scrollTop = 0;
        mainEl.scrollLeft = 0;
        try {
          await fullscreenPromise;
        } catch (err) {
          console.warn('Fullscreen request failed:', err);
        }
      } else {
        readerMode = false;
        const exitPromise = exitReaderFullscreen();
        currentScale = readerPrevScale || currentScale;
        await renderAll();
        mainEl.scrollTop = 0;
        mainEl.scrollLeft = 0;
        try {
          await exitPromise;
        } catch (err) {
          console.warn('Exit fullscreen failed:', err);
        }
      }
      updateToolbarStates();
      updatePageInfo();
    }

    toggleReaderBtn && toggleReaderBtn.addEventListener('click', () => toggleReader());
    
    // Listen for fullscreen changes to sync reader mode
    document.addEventListener('fullscreenchange', async () => {
      if (!document.fullscreenElement && readerMode) {
        readerMode = false;
        currentScale = readerPrevScale || currentScale;
        await renderAll();
        updateToolbarStates();
        updatePageInfo();
      }
    });

    // Purpose: Navigates forward or backward by a delta number of pages
    function goToPage(delta) {
      if (!pdfDoc) return;
      const pc = pdfDoc.numPages;
      currentPageIndex = clamp(currentPageIndex + delta, 0, pc - 1);

      if (readerMode) {
        applyReaderLayout();
        mainEl.scrollTop = 0;
        mainEl.scrollLeft = 0;
      } else {
        const t = pagesEl.querySelector(`.page[data-page="${currentPageIndex + 1}"]`);
        if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      updatePageInfo();
    }

    if (prevPageBtn) prevPageBtn.onclick = () => goToPage(-1);
    if (nextPageBtn) nextPageBtn.onclick = () => goToPage(1);

    document.addEventListener('keydown', (e) => {
      const tag = e.target.tagName;
      const editing = e.target.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        if (searchInput) {
          e.preventDefault();
          searchInput.focus();
          searchInput.select();
        }
        return;
      }

      if (e.key === 'Delete' && !editing && selectedAnnoEl) {
        const anno = selectedAnnoEl._anno;
        if (anno) {
          removeAnnotationElement(selectedAnnoEl, anno);
          e.preventDefault();
          return;
        }
      }

      if (!editing && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        toggleReader();
        return;
      }
      if (!editing && e.key === '+') performZoomIn();
      if (!editing && e.key === '-') performZoomOut();
      if (!editing && e.key === '1') performZoomReset();

  if (!editing && (e.key === 't' || e.key === 'T')) {
    e.preventDefault();
    if (selectTextTool) {
      selectTextTool.click();
    } else {
      setTool(currentTool === 'selectText' ? 'select' : 'selectText');
    }
  }
  if (!editing && (e.key === 'a' || e.key === 'A')) {
    e.preventDefault();
    if (textTool) {
      textTool.click();
    } else {
      setTool('textOnce');
    }
  }
  if (!editing && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    if (signatureTool) {
      signatureTool.click();
    } else if (!signatureDataUrl) {
      queueToolAfterIdentity('signatureOnce');
    } else {
      setTool('signatureOnce');
    }
  }
  if (!editing && (e.key === 'm' || e.key === 'M')) {
    e.preventDefault();
    if (commentTool) {
      commentTool.click();
    } else if (!userName) {
      queueToolAfterIdentity('commentOnce');
    } else {
      setTool('commentOnce');
    }
  }
  if (!editing && (e.key === 'h' || e.key === 'H')) {
    if (applyMarkupFromSelection('highlight')) {
      e.preventDefault();
      return;
    }
  }
  if (!editing && (e.key === 'x' || e.key === 'X')) {
    if (applyMarkupFromSelection('strike')) {
      e.preventDefault();
      return;
    }
  }
  if (!editing && (e.key === 'w' || e.key === 'W')) {
    e.preventDefault();
    if (fitWidthBtn) {
      fitWidthBtn.click();
    } else {
      fitToAvailableWidth();
    }
  }
  if (!editing && (e.key === 'p' || e.key === 'P')) {
    e.preventDefault();
    if (pdfDoc) {
      prepareForPrint().then(() => {
        document.body.classList.add('print-ready');
        window.print();
      });
    }
  }

      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !editing) {
        e.preventDefault();
        const d = e.key === 'ArrowUp' ? -120 : 120;
        const behavior = e.repeat ? 'auto' : 'smooth';
        mainEl.scrollBy({ top: d, behavior });
        return;
      }

      if (e.key === 'Escape') {
        setTool('select');
        hideTextToolbar();
        if (identityModal && !identityModal.classList.contains('hidden')) closeIdentityModal();
        if (helpModal && !helpModal.classList.contains('hidden')) helpModal.classList.add('hidden');
      }

      if (readerMode) {
        if (!editing && e.key === 'ArrowLeft') {
          e.preventDefault();
          goToPage(-1);
        }
        if (!editing && e.key === 'ArrowRight') {
          e.preventDefault();
          goToPage(1);
        }
      } else {
        if (!editing && e.key === 'ArrowLeft') {
          e.preventDefault();
          goToPage(-1);
        }
        if (!editing && e.key === 'ArrowRight') {
          e.preventDefault();
          goToPage(1);
        }
      }
    });

    let textToolbarTarget = null, textToolbarAnno = null;

    // Purpose: Positions the text formatting toolbar above the text annotation
    function positionTextToolbar(el) {
      if (!textToolbarTarget) return;
      const r = el.getBoundingClientRect();
      const pr = textStylePanel.getBoundingClientRect();
      const ph = pr.height || textStylePanel.offsetHeight || 0;
      const pw = pr.width || textStylePanel.offsetWidth || 0;

      let top = window.scrollY + r.top - ph - 8;
      let left = window.scrollX + r.left;

      if (top < 8) top = window.scrollY + r.bottom + 8;
      const maxL = window.scrollX + document.documentElement.clientWidth - pw - 8;
      if (left > maxL) left = maxL;

      textStylePanel.style.top = Math.max(8, top) + 'px';
      textStylePanel.style.left = Math.max(8, left) + 'px';
    }

    // Purpose: Shows the text formatting toolbar for a text annotation
    function showTextToolbar(el, anno) {
      textToolbarTarget = el;
      textToolbarAnno = anno;
      textFontFamily.value = anno.styles.fontFamily || 'Helvetica';
      textFontSize.value = parseInt(anno.styles.fontSize, 10) || 12;
      textBoldBtn.classList.toggle('active', anno.styles.fontWeight === 'bold');
      textItalicBtn.classList.toggle('active', anno.styles.fontStyle === 'italic');
      textColor.value = anno.styles.color || '#000000';
      textStylePanel.classList.remove('hidden');
      positionTextToolbar(el);
    }

    // Purpose: Hides the text formatting toolbar
    function hideTextToolbar() {
      textToolbarTarget = null;
      textToolbarAnno = null;
      textStylePanel.classList.add('hidden');
    }

/* ===== Find UI: show up/down + count only when there is input ===== */
const searchContainer = document.querySelector('.search-container');
// Purpose: Updates search UI visibility based on input presence
function updateSearchUIState(markDirty = false) {
  const has = (searchInput.value || '').trim().length > 0;
  searchContainer.classList.toggle('has-query', has);
  if (markDirty) {
    searchDirty = true;
  }
}
searchInput.addEventListener('input', () => updateSearchUIState(true));
updateSearchUIState(false);

/* ===== Page / Zoom compact boxes ===== */
const pageBox = document.getElementById('pageBox');
const zoomBox = document.getElementById('zoomBox');
const zoomMenu = document.getElementById('zoomMenu');
    // Purpose: Synchronizes page number and zoom percentage displays
    function syncInfoBoxes() {
      const pc = pdfDoc ? pdfDoc.numPages : 1;
      const pn = pdfDoc ? clamp(currentPageIndex + 1, 1, pc) : 1;
      
      // Only update text content if the input isn't active
      const pageInput = document.getElementById('pageInput');
      if (pageBox && (!pageInput || document.activeElement !== pageInput)) {
        pageBox.innerHTML = `${pn} / ${pc}`; // Restore original text
        pageBox.style.padding = '6px 8px'; // Restore padding
      } else if (pageInput) {
        // If input exists but isn't focused (e.g., page changed via arrow key)
        pageInput.value = pn;
        pageInput.max = pc;
        const pageTotal = document.getElementById('pageTotal');
        if (pageTotal) pageTotal.textContent = `/ ${pc}`;
      }
      
      if (zoomBox) {
        const baseline = defaultWidthScale || 1;
        const percent = Math.round((currentScale / baseline) * 100);
        zoomBox.textContent = `${percent}%`;
      }
    }
    // Purpose: Updates page info display (wrapper for syncInfoBoxes)
    function updatePageInfo() { syncInfoBoxes(); }
    syncInfoBoxes();
   
    /* Make pageBox editable via prompt */
    pageBox?.addEventListener('click', (e) => {
      if (!pdfDoc || e.target.tagName === 'INPUT') return;
      if (document.getElementById('pageInput')) return; // Already open
    
      const pc = pdfDoc.numPages;
      const pn = clamp(currentPageIndex + 1, 1, pc);
    
      pageBox.innerHTML = ''; // Clear "1 / 1"
      pageBox.style.padding = '4px 6px'; // Adjust padding
    
      const pageInput = document.createElement('input');
      pageInput.id = 'pageInput';
      pageInput.type = 'number';
      pageInput.min = '1';
      pageInput.max = pc;
      pageInput.value = pn;
      pageInput.style.width = '40px';
      pageInput.style.textAlign = 'right';
      pageInput.style.border = '1px solid #ccc';
      pageInput.style.borderRadius = '3px';
      pageInput.style.fontSize = '0.85rem';
      pageInput.style.fontFamily = 'var(--font-sans)';
    
      const pageTotal = document.createElement('span');
      pageTotal.id = 'pageTotal';
      pageTotal.style.whiteSpace = 'pre';
      pageTotal.style.paddingLeft = '4px';
      pageTotal.textContent = `/ ${pc}`;
    
      pageBox.appendChild(pageInput);
      pageBox.appendChild(pageTotal);
    
      pageInput.focus();
      pageInput.select();

      // Purpose: Handles blur event to navigate to entered page number
      const handler = () => {
        const n = parseInt(pageInput.value || '', 10);
        if (!Number.isNaN(n)) {
          goToPageNumber(n); // This will call syncInfoBoxes
        } else {
          syncInfoBoxes(); // Restore if invalid
        }
        // Remove listener to prevent memory leaks
        pageInput.removeEventListener('blur', handler);
        pageInput.removeEventListener('keydown', keyHandler);
      };

      // Purpose: Handles keyboard input for page number field
      const keyHandler = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          pageInput.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          pageInput.value = pn; // Reset value
          pageInput.blur();
        }
      };
    
      pageInput.addEventListener('blur', handler, { once: true });
      pageInput.addEventListener('keydown', keyHandler);
    });

/* ===== Zoom menu behavior ===== */
// Purpose: Shows the zoom menu dropdown below the zoom box
function showZoomMenu(anchorEl) {
  const r = anchorEl.getBoundingClientRect();
  zoomMenu.style.left = `${window.scrollX + r.left}px`;
  zoomMenu.style.top = `${window.scrollY + r.bottom + 6}px`;
  zoomMenu.style.display = 'block';
  zoomMenu.setAttribute('aria-hidden', 'false');
}
// Purpose: Hides the zoom menu dropdown
function hideZoomMenu() {
  zoomMenu.style.display = 'none';
  zoomMenu.setAttribute('aria-hidden', 'true');
}
zoomBox?.addEventListener('click', (e) => {
  const visible = zoomMenu.style.display === 'block';
  if (visible) hideZoomMenu(); else showZoomMenu(e.currentTarget);
});
document.addEventListener('click', (e) => {
  if (!zoomMenu.contains(e.target) && e.target !== zoomBox) hideZoomMenu();
}, true);

/* Zoom menu actions (reuse existing controls) */
document.getElementById('zmIn')?.addEventListener('click', () => { performZoomIn(); hideZoomMenu(); });
document.getElementById('zmOut')?.addEventListener('click', () => { performZoomOut(); hideZoomMenu(); });
document.getElementById('zm100')?.addEventListener('click', () => { performZoomReset(); hideZoomMenu(); });
document.getElementById('zmFit')?.addEventListener('click', () => { fitToAvailableWidth(); hideZoomMenu(); });
document.getElementById('zmReader')?.addEventListener('click', () => {
  toggleReader();
  hideZoomMenu();
});

/* Keep boxes in sync whenever scale or page changes */
const _origSetScale = setScale;
setScale = function (s) { _origSetScale(s); syncInfoBoxes(); };
const _origGoToPageNumber = goToPageNumber;
goToPageNumber = function (n) { _origGoToPageNumber(n); syncInfoBoxes(); };
const _origGoToPage = goToPage;
goToPage = function (d) { _origGoToPage(d); syncInfoBoxes(); };

    textFontFamily.addEventListener('change', () => {
      if (!textToolbarTarget || !textToolbarAnno) return;
      textToolbarAnno.styles.fontFamily = textFontFamily.value;
      textToolbarTarget.style.fontFamily = textFontFamily.value;
    });
    textFontSize.addEventListener('change', () => {
      if (!textToolbarTarget || !textToolbarAnno) return;
      const s = clamp(parseInt(textFontSize.value, 10) || 12, 8, 96);
      textToolbarAnno.styles.fontSize = String(s);
      textToolbarTarget.style.fontSize = s + 'px';
    });
    textBoldBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (!textToolbarTarget || !textToolbarAnno) return;
      const b = textToolbarAnno.styles.fontWeight === 'bold';
      textToolbarAnno.styles.fontWeight = b ? 'normal' : 'bold';
      textToolbarTarget.style.fontWeight = textToolbarAnno.styles.fontWeight;
      textBoldBtn.classList.toggle('active', !b);
    });
    textItalicBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (!textToolbarTarget || !textToolbarAnno) return;
      const it = textToolbarAnno.styles.fontStyle === 'italic';
      textToolbarAnno.styles.fontStyle = it ? 'normal' : 'italic';
      textToolbarTarget.style.fontStyle = textToolbarAnno.styles.fontStyle;
      textItalicBtn.classList.toggle('active', !it);
    });
    textColor.addEventListener('input', () => {
      if (!textToolbarTarget || !textToolbarAnno) return;
      textToolbarAnno.styles.color = textColor.value;
      textToolbarTarget.style.color = textColor.value;
    });

    document.addEventListener('click', (e) => {
      if (textStylePanel.contains(e.target) || (textToolbarTarget && textToolbarTarget.contains(e.target))) return;
      hideTextToolbar();
    });
    // NOTE: Scroll listeners for text toolbar positioning and is-scrolling class
    // have been consolidated into the main scroll handler near the top of the file (~line 480)

    identityCtx.lineCap = 'round';
    identityCtx.lineJoin = 'round';
    identityCtx.lineWidth = 2;
    identityCtx.strokeStyle = '#111';
    let identityDrawing = false;

    identitySignatureCanvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      identityDrawing = true;
      identitySignatureCanvas.setPointerCapture(e.pointerId);
      identityCtx.beginPath();
      identityCtx.moveTo(e.offsetX, e.offsetY);
      identityHasInk = true;
    });
    identitySignatureCanvas.addEventListener('pointermove', (e) => {
      if (identityDrawing) e.preventDefault();
      if (!identityDrawing) return;
      identityCtx.lineTo(e.offsetX, e.offsetY);
      identityCtx.stroke();
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => {
      identitySignatureCanvas.addEventListener(ev, (e) => {
        if (ev === 'pointerup' && identitySignatureCanvas.hasPointerCapture(e.pointerId)) {
          identitySignatureCanvas.releasePointerCapture(e.pointerId);
        }
        identityDrawing = false;
      });
    });
    identityClear.onclick = () => {
      identityCtx.clearRect(0, 0, identitySignatureCanvas.width, identitySignatureCanvas.height);
      identityHasInk = false;
    };
    identityClose.onclick = () => closeIdentityModal();
    identitySave.onclick = () => {
      const name = (identityName.value || '').trim();
      if (!name) {
        identityName.focus();
        return;
      }
      userName = name;
      localStorage.setItem('userName', userName);
      signatureDataUrl = identityHasInk ? identitySignatureCanvas.toDataURL('image/png') : null;
      if (signatureDataUrl) {
        localStorage.setItem('userSignature', signatureDataUrl);
      } else {
        localStorage.removeItem('userSignature');
      }
      updateIdentityDisplay();
      updateToolbarStates();
      closeIdentityModal(true);
    };

    setTool('select');
    updateIdentityDisplay();
    updateToolbarStates();

    (async function initialiseViewerSource() {
      let sourceUrl = null;
      try {
        const u = new URL(location.href);
        sourceUrl = u.searchParams.get('src');
      } catch (err) {
        console.warn('Unable to parse viewer location', err);
      }

      if ((!sourceUrl || !sourceUrl.trim()) && isExtension && chrome.runtime?.sendMessage) {
        try {
          const response = await sendRuntimeMessage({ action: 'getPdfUrl' });
          if (response?.pdfUrl) {
            sourceUrl = response.pdfUrl;
          }
        } catch (err) {
          console.warn('Failed to resolve PDF URL from background', err);
        }
      }

      if (!sourceUrl || !sourceUrl.trim()) {
        showLoadError('No PDF source was provided for this viewer tab.', null);
        return;
      }

      sourceUrl = normalizePdfSourceUrl(sourceUrl.trim());
      hideLoadError();

      try {
        let bytes = null;
        if (isExtension && chrome.runtime?.sendMessage) {
          const response = await sendRuntimeMessage({ action: 'fetchPdf', url: sourceUrl });
          if (!response?.success || !Array.isArray(response.data)) {
            throw new Error(response?.error || 'Failed to retrieve PDF from extension background.');
          }
          bytes = new Uint8Array(response.data);
        } else {
          const res = await fetch(sourceUrl);
          if (!res.ok) {
            throw new Error(`Failed to load PDF (status ${res.status})`);
          }
          const buf = await res.arrayBuffer();
          bytes = new Uint8Array(buf);
        }

        // Extract filename from URL
        try {
          const urlObj = new URL(sourceUrl);
          const pathname = urlObj.pathname;
          const filename = pathname.substring(pathname.lastIndexOf('/') + 1);
          if (filename && filename.endsWith('.pdf')) {
            currentPdfFilename = decodeURIComponent(filename);
          }
        } catch (err) {
          // If URL parsing fails, keep default filename
        }

        await loadPdfBytesArray(bytes);
        hideLoadError();
      } catch (err) {
        console.error('Failed to load PDF', err);
        // If fetching fails (likely auth/cookies/CORS), create a direct download link
        const fallbackLink = document.createElement('a');
        fallbackLink.href = sourceUrl;
        fallbackLink.textContent = "Click here to download original PDF";
        fallbackLink.download = ""; // Trigger download attribute
        
        // Append this link to your error message or replace the banner content
        showLoadError(err?.message || 'Failed to load PDF.', sourceUrl);
        
        // Locate the banner we just showed and append the direct link
        const banner = document.getElementById('loadErrorBanner');
        if(banner) {
            const downloadBtn = document.createElement('button');
            downloadBtn.innerText = "Download / Open Native";
            downloadBtn.style.marginLeft = "10px";
            downloadBtn.onclick = () => window.open(sourceUrl, '_blank');
            banner.appendChild(downloadBtn);
        }
      }
    })();

// Prepare a print-only rendering of the document
    let printPrepared = false;
    let printInFlight = null;

    // Purpose: Renders annotations on a print canvas layer
    function renderAnnotationsForPrint(layer, pageNum) {
      const list = annotations[String(pageNum)] || [];
      if (!list.length) return;
      for (const anno of list) {
        if (anno.type === 'comment') continue;
        if (anno.type === 'text') {
          const styles = anno.styles || {};
          const div = document.createElement('div');
          div.className = 'print-text';
          div.style.left = `${anno.x}px`;
          div.style.top = `${anno.y}px`;
          const w = Math.max(60, anno.boxWpt || 200);
          div.style.width = `${w}px`;
          div.style.whiteSpace = 'pre-wrap';
          div.style.fontFamily = styles.fontFamily || 'Helvetica';
          div.style.fontWeight = styles.fontWeight || 'normal';
          div.style.fontStyle = styles.fontStyle || 'normal';
          const fs = parseInt(styles.fontSize, 10) || 12;
          div.style.fontSize = `${fs}px`;
          div.style.color = styles.color || '#000';
          div.textContent = anno.content || '';
          layer.appendChild(div);
        } else if (anno.type === 'signature') {
          const box = document.createElement('div');
          box.className = 'print-signature';
          box.style.left = `${anno.x}px`;
          box.style.top = `${anno.y}px`;
          const w = parseFloat(anno.w) || 200;
          const h = parseFloat(anno.h) || 80;
          box.style.width = `${w}px`;
          box.style.height = `${h}px`;
          const img = document.createElement('img');
          img.src = anno.dataUrl;
          img.alt = 'Signature';
          img.draggable = false;
          box.appendChild(img);
          layer.appendChild(box);
        } else if (anno.type === 'highlight') {
          const rects = Array.isArray(anno.rects) ? anno.rects : [];
          rects.forEach(rect => {
            const hl = document.createElement('div');
            hl.style.position = 'absolute';
            hl.style.left = `${rect.x}px`;
            hl.style.top = `${rect.y}px`;
            hl.style.width = `${rect.w}px`;
            hl.style.height = `${rect.h}px`;
            hl.style.background = 'rgba(255, 241, 118, 0.5)';
            layer.appendChild(hl);
          });
        } else if (anno.type === 'strike') {
          const rects = Array.isArray(anno.rects) ? anno.rects : [];
          rects.forEach(rect => {
            const box = document.createElement('div');
            box.style.position = 'absolute';
            box.style.left = `${rect.x}px`;
            box.style.top = `${rect.y}px`;
            box.style.width = `${rect.w}px`;
            box.style.height = `${rect.h}px`;
            const line = document.createElement('div');
            line.style.position = 'absolute';
            line.style.left = '0';
            line.style.right = '0';
            line.style.top = '50%';
            line.style.borderTop = '3px solid rgba(220, 38, 38, 0.85)';
            line.style.transform = 'translateY(-50%)';
            box.appendChild(line);
            layer.appendChild(box);
          });
        }
      }
    }

    // Purpose: Renders a single page at high resolution for printing
    async function renderPrintPage(pageNum) {
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const printViewport = page.getViewport({ scale: PRINT_UNITS });
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { alpha: false });
      canvas.width = Math.floor(printViewport.width);
      canvas.height = Math.floor(printViewport.height);
      canvas.style.width = `${baseViewport.width}px`;
      canvas.style.height = `${baseViewport.height}px`;
      const printParams = { canvasContext: ctx, viewport: printViewport };
      const formsMode = pdfjsLib?.AnnotationMode?.ENABLE_FORMS;
      if (typeof formsMode === 'number') {
        printParams.annotationMode = formsMode;
      }
      const renderTask = page.render(printParams);
      await renderTask.promise;
      const wrapper = document.createElement('div');
      wrapper.className = 'print-page';
      wrapper.dataset.page = String(pageNum);
      wrapper.style.width = `${baseViewport.width}px`;
      wrapper.style.height = `${baseViewport.height}px`;
      wrapper.appendChild(canvas);
      const layer = document.createElement('div');
      layer.className = 'print-layer';
      layer.style.width = `${baseViewport.width}px`;
      layer.style.height = `${baseViewport.height}px`;
      renderAnnotationsForPrint(layer, pageNum);
      wrapper.appendChild(layer);
      printContainer?.appendChild(wrapper);
    }

    // Purpose: Prepares all pages for printing at high resolution
    async function prepareForPrint() {
      if (!pdfDoc || !printContainer) return;
      if (printPrepared) return;
      if (printInFlight) {
        await printInFlight;
        return;
      }
      printInFlight = (async () => {
        printContainer.innerHTML = '';
        for (let i = 1; i <= pdfDoc.numPages; i++) {
          await renderPrintPage(i);
        }
        printPrepared = true;
      })();
      try {
        await printInFlight;
      } finally {
        printInFlight = null;
      }
    }

    window.addEventListener('beforeprint', () => {
      if (!pdfDoc) return;
      document.body.classList.add('print-ready');
      prepareForPrint().catch(err => console.error('Print preparation failed:', err));
    });

    window.addEventListener('afterprint', () => {
      printPrepared = false;
      if (printContainer) printContainer.innerHTML = '';
      document.body.classList.remove('print-ready');
    });

    window.addEventListener('resize', () => {
      dpr = window.devicePixelRatio || 1;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(async () => {
        if (!pdfDoc) return;

        const prevBase = defaultWidthScale;
        const newBase = await computeWidthScale(DEFAULT_WIDTH_FRACTION);
        const atDefault = !readerMode && Math.abs(currentScale - prevBase) < 0.01;
        if (Number.isFinite(newBase)) defaultWidthScale = newBase;
        if (readerMode) {
          setScale(await computeReaderFitScale());
          updateToolbarStates();
        } else if (atDefault && Number.isFinite(newBase)) {
          setScale(newBase);
        }
        updateCurrentPageFromScroll();
      }, 120);
    });