// JavaScript / video-page.js / Browser & Node / Dedicated MV Page Controller
// Part of Eclipse Music Player — MIT License

(function () {
  class VideoPageController {
    constructor(options = {}) {
      this.videoMode = options.videoMode || null;
      this.container = options.container || null;
      this.isOpen = false;
      this.returnSurface = 'now-playing';
      this.onOpen = typeof options.onOpen === 'function' ? options.onOpen : null;
      this.onClose = typeof options.onClose === 'function' ? options.onClose : null;

      if (this.videoMode && this.container) {
        this.videoMode.registerContainer('video-page', this.container);
      }
    }

    open(returnSurface = 'now-playing') {
      this.returnSurface = returnSurface || 'now-playing';
      this.isOpen = true;
      if (this.videoMode) {
        if (this.container) {
          this.videoMode.registerContainer('video-page', this.container);
        }
        this.videoMode.switchSurface('video-page');
      }
      if (this.onOpen) this.onOpen();
      return true;
    }

    close() {
      if (!this.isOpen) return false;
      this.isOpen = false;
      if (this.videoMode) {
        this.videoMode.switchSurface(this.returnSurface || 'now-playing');
      }
      if (this.onClose) this.onClose();
      return true;
    }
  }

  if (typeof module !== 'undefined') {
    module.exports = VideoPageController;
  } else {
    window.VideoPageController = VideoPageController;
  }
})();
