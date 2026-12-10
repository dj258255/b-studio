(() => {
  var names = {"1":"MEDIA_ERR_ABORTED","2":"MEDIA_ERR_NETWORK","3":"MEDIA_ERR_DECODE","4":"MEDIA_ERR_SRC_NOT_SUPPORTED"};
  document.addEventListener('error', function (event) {
    var target = event.target;
    if (!target || !target.tagName) return;
    var tag = target.tagName.toLowerCase();
    var src = target.currentSrc || target.src || '';
    if (tag === 'video' || tag === 'audio') {
      var code = target.error && target.error.code;
      var reason = code ? (names[code] || ('code ' + code)) : 'unknown';
      window.__bStudioMediaError__(tag + ' ' + reason + ' ' + src);
    } else if (tag === 'img') {
      window.__bStudioMediaError__('img 이미지를 불러오지 못했습니다 ' + src);
    }
  }, true);
})();