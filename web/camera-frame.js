window.addEventListener('error', event => {
  if (!document.querySelector('canvas') || event.message?.includes('WebGL')) {
    document.getElementById('camera-error').hidden = false;
  }
});
