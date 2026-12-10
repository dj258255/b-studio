((texts) => {
  var TOL = 1;
  var vw = window.innerWidth, vh = window.innerHeight;
  var scrolled = Math.max(Math.abs(Math.round(window.scrollY || 0)), Math.abs(Math.round(window.scrollX || 0)));
  if (scrolled > TOL) return { width: vw, height: vh, findings: texts.map(function (text) { return { text: text, visible: false, problem: { kind: 'scrolled', px: scrolled } }; }) };
  var norm = function (s) { return (s || '').replace(/\s+/g, ' ').trim(); };
  var all = Array.prototype.slice.call(document.body ? document.body.querySelectorAll('*') : []);
  all = all.filter(function (el) { return !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD|TITLE|META|LINK)$/.test(el.tagName); });
  var textOf = new Map();
  all.forEach(function (el) { textOf.set(el, norm(el.textContent)); });
  var describe = function (el) {
    var tag = el.tagName.toLowerCase();
    var classes = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean).slice(0, 2);
    if (classes.length) return tag + '.' + classes.join('.');
    return el.id ? tag + '#' + el.id : tag;
  };
  var judge = function (el) {
    var rect = el.getBoundingClientRect();
    var style = getComputedStyle(el);
    if (el.getClientRects().length === 0 || rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.visibility === 'collapse') return { kind: 'hidden' };
    if (rect.width < 2 || rect.height < 2 || (style.clip && style.clip !== 'auto')) return { kind: 'hidden' };
    var opacity = 1;
    for (var o = el; o && o.nodeType === 1; o = o.parentElement) opacity *= parseFloat(getComputedStyle(o).opacity || '1');
    if (opacity < 0.1) return { kind: 'hidden' };
    var left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
    var skipUntilPositioned = style.position === 'absolute';
    var escapes = style.position === 'fixed';
    var cur = el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement && !escapes) {
      var cs = getComputedStyle(cur);
      if (skipUntilPositioned) {
        if (cs.position !== 'static') skipUntilPositioned = false; else { cur = cur.parentElement; continue; }
      }
      var clipX = cs.overflowX !== 'visible', clipY = cs.overflowY !== 'visible';
      if (clipX || clipY) {
        var box = cur.getBoundingClientRect();
        var cl = box.left + cur.clientLeft, ct = box.top + cur.clientTop, cr = cl + cur.clientWidth, cb = ct + cur.clientHeight;
        if (clipY && bottom - cb > TOL) return { kind: 'clipped', side: 'bottom', px: Math.round(bottom - cb), by: describe(cur) };
        if (clipY && ct - top > TOL) return { kind: 'clipped', side: 'top', px: Math.round(ct - top), by: describe(cur) };
        if (clipX && right - cr > TOL) return { kind: 'clipped', side: 'right', px: Math.round(right - cr), by: describe(cur) };
        if (clipX && cl - left > TOL) return { kind: 'clipped', side: 'left', px: Math.round(cl - left), by: describe(cur) };
      }
      if (cs.position === 'fixed') break;
      cur = cur.parentElement;
    }
    if (bottom - vh > TOL) return { kind: 'below', px: Math.round(bottom - vh) };
    if (-top > TOL) return { kind: 'above', px: Math.round(-top) };
    if (right - vw > TOL) return { kind: 'right', px: Math.round(right - vw) };
    if (-left > TOL) return { kind: 'left', px: Math.round(-left) };
    // 다른 요소가 위에 덮여 있는지: 가운데 점의 맨 위 요소가 이 요소와 안팎 관계가 아니면 덮인 것이다.
    // pointer-events:none인 요소는 이 방법으로 알 수 없어 건너뛴다(비활성 버튼에 흔하다)
    if (style.pointerEvents !== 'none') {
      var hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) return { kind: 'covered', by: describe(hit) };
    }
    return null;
  };
  var findings = texts.map(function (text) {
    var needle = norm(text);
    var candidates = all.filter(function (el) {
      if (!textOf.get(el).includes(needle)) return false;
      return !Array.prototype.some.call(el.children, function (child) { return textOf.has(child) && textOf.get(child).includes(needle); });
    });
    if (candidates.length === 0) return { text: text, visible: false, problem: { kind: 'absent' } };
    var worst = null;
    for (var i = 0; i < candidates.length; i++) {
      var problem = judge(candidates[i]);
      if (!problem) return { text: text, visible: true };
      // 여러 요소가 모두 안 보이면 숨겨짐보다 "보이려다 잘린" 쪽이 고칠 단서가 많아 그쪽을 알린다
      if (!worst || (worst.kind === 'hidden' && problem.kind !== 'hidden')) worst = problem;
    }
    return { text: text, visible: false, problem: worst };
  });
  return { width: vw, height: vh, findings: findings };
})