// d:/Eclipse/eclipse-pc/src/renderer/modules/settings-shell.js
// Language: JavaScript (browser renderer) | Target: Eclipse PC #view-settings | Dependencies: none

(function initSettingsShellModule() {
  'use strict';

  const CATEGORY_META = [
    {
      id: 'home',
      title: 'Overview',
      shortTitle: 'Overview',
      group: 'top',
      description: 'Quick access, live app status, and every settings category.'
    },
    {
      id: 'interface',
      title: 'Interface',
      shortTitle: 'Interface',
      group: 'preferences',
      description: 'Language, scaling, typography, layout, and visualizers.',
      iconPath: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><line x1="3" x2="21" y1="9" y2="9"/><line x1="9" x2="9" y1="21" y2="9"/>'
    },
    {
      id: 'theme',
      title: 'Theme & Colors',
      shortTitle: 'Theme & Colors',
      group: 'preferences',
      description: 'Dark or light mode, studio palettes, accent color, and seasonal effects.',
      iconPath: '<circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.7-.8 1.7-1.7 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.8-1.7 1.7-1.7H16c3.3 0 6-2.7 6-6 0-4.9-4.5-8.4-10-8.4z"/>'
    },
    {
      id: 'banners',
      title: 'Banners & Media',
      shortTitle: 'Banners & Media',
      group: 'preferences',
      description: 'Artwork banners, custom background media, blur, opacity, and fade.',
      iconPath: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>'
    },
    {
      id: 'tracks',
      title: 'Tracks & Playback',
      shortTitle: 'Tracks & Playback',
      group: 'preferences',
      description: 'Library tabs, audio output, crossfade, lyrics, and playback behavior.',
      iconPath: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'
    },
    {
      id: 'integrations',
      title: 'Account & Integrations',
      shortTitle: 'Account & Integrations',
      group: 'extensions',
      description: 'Connected services, cloud sync, scrobbling, presence, and playlist import.',
      iconPath: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>'
    },
    {
      id: 'custom-themes',
      title: 'Custom Themes',
      shortTitle: 'Custom Themes',
      group: 'extensions',
      description: 'Import, preview, toggle, and manage custom CSS theme files.',
      iconPath: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/>'
    },
    {
      id: 'plugins',
      title: 'Plugins',
      shortTitle: 'Plugins',
      group: 'extensions',
      description: 'Manage local JavaScript extensions and reload the plugins folder.',
      iconPath: '<path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"/>'
    },
    {
      id: 'storage',
      title: 'Storage & Downloads',
      shortTitle: 'Storage & Downloads',
      group: 'extensions',
      description: 'Cache, offline tracks, folders, required tools, and backups.',
      iconPath: '<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>'
    },
    {
      id: 'advanced',
      title: 'Advanced',
      shortTitle: 'Advanced',
      group: 'system',
      description: 'Streaming quality, proxy, tray behavior, media keys, layout flags, and CSS.',
      iconPath: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>'
    },
    {
      id: 'about',
      title: 'About & Updates',
      shortTitle: 'About & Updates',
      group: 'system',
      description: 'Version details, software updates, diagnostics, analytics, and support.',
      iconPath: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'
    }
  ];

  const CATEGORY_MAP = new Map(CATEGORY_META.map((c) => [c.id, c]));

  // Technical synonyms only (diacritic-folded, lowercase).
  const ALIASES = {
    'setting-ui-lang-row': ['language', 'locale', 'translate', 'translation', 'i18n', 'english'],
    'btn-hide-titlebar': ['titlebar', 'header', 'top bar', 'window bar', 'frameless'],
    'btn-autohide-timestamps': ['timestamp', 'duration', 'time', 'timeline', 'scrubber'],
    'settings-slider-scale': ['scale', 'zoom', 'dpi', 'size', 'ui size'],
    'slider-font-scale': ['font', 'text size', 'font size', 'typography'],
    'setting-interface-font': ['font', 'typeface', 'typography', 'sans'],
    'icon-pack-trigger': ['icons', 'icon style', 'glyphs'],
    'setting-search-pos-row': ['searchbar', 'search bar', 'search position', 'top'],
    'setting-engine-api-row': ['search engine', 'source', 'backend', 'platform'],
    'btn-compact-engine-btns': ['compact', 'engine buttons', 'small buttons'],
    'btn-hide-engine-btns': ['hide', 'engine buttons', 'platform switcher'],
    'slider-corner-radius': ['radius', 'round', 'corners', 'rounded', 'pill'],
    'slider-ui-alpha': ['opacity', 'transparency', 'glass', 'alpha', 'translucent', 'blur'],
    'btn-reset-ui-alpha': ['opacity', 'transparency', 'alpha', 'reset'],
    'slider-canvas-ui-alpha': ['canvas', 'opacity', 'alpha', 'transparency'],
    'slider-text-alpha': ['text opacity', 'contrast', 'dim', 'alpha'],
    'btn-no-hand-cursor': ['cursor', 'pointer', 'mouse', 'arrow', 'hand'],
    'btn-bar-wave': ['wave', 'visualizer', 'spectrum', 'bottom bar', 'playbar'],
    'setting-bar-viz-opacity': ['visualizer', 'opacity', 'wave', 'playbar'],
    'setting-bar-viz-sens': ['visualizer', 'sensitivity', 'gain', 'react', 'wave'],
    'setting-bar-viz-smooth': ['visualizer', 'smooth', 'damping', 'wave'],
    'btn-viz-connected': ['liquid', 'connected', 'visualizer', 'wave', 'karaoke'],
    'toggle-m3-cover': ['cover', 'shape', 'artwork', 'bottom bar', 'rounded'],
    'toggle-m3-hero-covers': ['cover', 'shape', 'artwork', 'now playing', 'karaoke'],
    'toggle-explicit-tag': ['explicit', 'tag', 'badge', 'clean', 'parental'],
    'btn-tvk-visualizer-setting': ['karaoke', 'fullscreen', 'visualizer', 'wave'],
    'btn-tvk-visualizer-lyrics-setting': ['karaoke', 'lyrics', 'visualizer'],
    'slider-tvk-vis-opacity-setting': ['karaoke', 'visualizer', 'opacity'],
    'slider-viz-smooth': ['visualizer', 'smooth', 'damping', 'wave'],
    'slider-viz-sens': ['visualizer', 'sensitivity', 'reactivity', 'wave'],
    'btn-perf-mode': ['performance', 'perf', 'fast', 'cpu', 'gpu', 'lag', 'battery', 'low spec'],
    'setting-sidebar-home-customizer': ['sidebar', 'home', 'order', 'drag', 'layout', 'reorder'],
    'setting-seasonal-effects': ['holiday', 'christmas', 'snow', 'snowfall', 'winter', 'tet', 'lunar new year', 'new year', 'blossom', 'lantern', 'hoa mai', 'hoa dao', 'seasonal', 'effects'],
    'setting-palette-style': ['palette', 'color scheme', 'tonal', 'accent'],
    'setting-eclipse-studio-palettes': ['palette', 'preset', 'studio', 'neon', 'color', 'theme'],
    'settings-custom-color-input': ['accent', 'color', 'hex', 'hue', 'tint', 'primary'],
    'slider-theme-hue': ['hue', 'color', 'tint', 'wheel'],
    'slider-theme-intensity': ['intensity', 'saturation', 'vibrance', 'vivid'],
    'btn-intensity-bg': ['background', 'intensity', 'tint', 'saturation'],
    'slider-theme-brightness': ['brightness', 'luminance', 'lightness', 'dim'],
    'slider-mesh-brightness': ['mesh', 'gradient', 'blur', 'brightness', 'background'],
    'btn-configure-mesh': ['mesh', 'gradient', 'customizer', 'animation', 'blur'],
    'btn-highlight-buttons': ['highlight', 'buttons', 'accent', 'glow'],
    'btn-pick-custom-home-icon': ['icon', 'home icon', 'app icon', 'logo'],
    'adv:banners': ['banner', 'artwork', 'header', 'backdrop'],
    'btn-toggle-track-banners': ['track banner', 'song banner', 'artwork'],
    'btn-choose-banner-media': ['banner', 'image', 'video', 'wallpaper', 'media'],
    'setting-banner-fit-row': ['banner', 'fit', 'crop', 'cover', 'contain'],
    'slider-banner-blur': ['blur', 'banner', 'backdrop', 'soft'],
    'slider-banner-opacity': ['opacity', 'banner', 'fade', 'alpha'],
    'slider-banner-fade': ['fade', 'mask', 'banner', 'gradient'],
    'btn-choose-custom-bg': ['background', 'wallpaper', 'image', 'video', 'custom bg'],
    'slider-bg-opacity': ['background', 'opacity', 'alpha', 'transparency'],
    'slider-bg-blur': ['background', 'blur', 'frosted', 'glass'],
    'adv:cover_bg': ['cover background', 'album art background', 'blur'],
    'slider-cover-bg-brightness': ['cover background', 'brightness', 'dim'],
    'btn-search-artists': ['search', 'artists', 'results'],
    'btn-show-local': ['local', 'my files', 'offline files', 'mp3', 'flac'],
    'btn-show-albums': ['albums', 'tab', 'library'],
    'btn-like-album-tracks': ['like', 'favorite', 'album', 'save'],
    'setting-blocked-manager': ['block', 'blocked', 'mute', 'hide artist', 'blacklist'],
    'btn-smooth-presets': ['preset', 'smooth', 'transition', 'eq'],
    'btn-persist-sound-settings': ['persist', 'save', 'remember', 'volume', 'sound', 'audio'],
    'btn-wavy-progress': ['progress', 'wavy', 'wave', 'scrubber', 'seekbar'],
    'btn-progress-knob': ['progress', 'knob', 'thumb', 'handle', 'seekbar'],
    'btn-progress-bg': ['progress', 'track', 'rail', 'seekbar'],
    'setting-audio-output-row': ['output', 'speaker', 'headphones', 'device', 'sink', 'volume'],
    'slider-crossfade': ['crossfade', 'fade', 'transition', 'gapless', 'mix', 'blend'],
    'card-prefer-official-audio': ['audio', 'official', 'music video', 'mv', 'stream'],
    'card-automix-dj': ['automix', 'dj', 'mix', 'transition', 'crossfade', 'tempo', 'bpm'],
    'slider-stream-timeout': ['timeout', 'buffer', 'network', 'stream', 'loading'],
    'btn-tr-enabled': ['lyrics', 'translation', 'translate', 'subtitles'],
    'setting-tr-lang-row': ['lyrics', 'translation', 'language'],
    'setting-tr-auto-row': ['lyrics', 'auto translate', 'translation'],
    'setting-lyrics-ease-row': ['lyrics', 'animation', 'ease', 'scroll'],
    'setting-lyrics-speed-row': ['lyrics', 'animation', 'speed'],
    'setting-lyrics-source-row': ['lyrics', 'source', 'provider', 'synced'],
    'setting-word-source-row': ['lyrics', 'word by word', 'karaoke', 'synced'],
    'setting-lyrics-wordstyle-row': ['lyrics', 'word style', 'karaoke', 'highlight'],
    'setting-lyrics-tightness-row': ['lyrics', 'gradient', 'tightness', 'karaoke'],
    'card-profiles': ['profile', 'profiles', 'user', 'workspace', 'switch', 'multi profile', 'backup', 'export', 'import', 'isolated'],
    'card-p2p-sync': ['peer to peer', 'p2p', 'sync', 'webrtc', 'pair', 'link code', 'devices', 'signaling', 'tombstone'],
    'card-discord-rpc': ['rich presence', 'rpc', 'status', 'activity'],
    'card-lastfm': ['scrobble', 'scrobbling', 'history', 'account'],
    'card-listenbrainz': ['scrobble', 'scrobbling', 'history', 'token'],
    'card-sponsorblock': ['sponsor', 'skip', 'intro', 'outro', 'segment'],
    'card-skip-silence': ['silence', 'skip', 'gap', 'quiet', 'dead air'],
    'card-cloud-sync-toggle': ['cloud', 'sync', 'library', 'two way', 'backup'],
    'card-json-import': ['import', 'backup', 'json', 'playlist', 'restore'],
    'btn-open-clear-cache': ['cache', 'clear', 'clean', 'temp', 'storage', 'disk'],
    'tools-row': ['tools', 'binary', 'ffmpeg', 'encoder', 'download'],
    'offline-storage-item': ['offline', 'download', 'saved', 'storage', 'clear'],
    'music-folder-item': ['folder', 'directory', 'music folder', 'path', 'storage'],
    'download-folder-item': ['folder', 'directory', 'download', 'save path', 'storage'],
    'export-all-playlists-item': ['export', 'backup', 'json', 'playlists', 'save'],
    'import-json-playlists-item': ['import', 'restore', 'json', 'playlists'],
    'auto-save-profile-item': ['autosave', 'backup', 'profile', 'recovery'],
    'export-account-item': ['export', 'backup', 'account', 'rfacc'],
    'import-account-item': ['import', 'restore', 'account', 'rfacc'],
    'btn-classic-sidebar': ['sidebar', 'classic', 'compact', 'floating', 'navigation'],
    'setting-desktop-shortcut': ['shortcut', 'desktop', 'menu', 'launcher', 'icon'],
    'setting-proxy-manager': ['proxy', 'socks5', 'http', 'network', 'bypass', 'tunnel', 'vpn'],
    'setting-song-quality': ['quality', 'bitrate', 'audio quality', 'hq', 'max', 'high', 'lossless', 'codec', 'stream'],
    'btn-tray-on-close': ['tray', 'close', 'background', 'minimize', 'system tray', 'notification area'],
    'setting-win-media-keys': ['hotkey', 'shortcut', 'media keys', 'keyboard', 'windows', 'global'],
    'btn-multi-instance': ['instance', 'window', 'duplicate', 'multiple'],
    'adv:online_lyrics': ['lyrics', 'online', 'lookup', 'search'],
    'adv:karaoke_words': ['karaoke', 'word', 'highlight', 'lyrics'],
    'adv:lyrics_autoscroll': ['lyrics', 'scroll', 'autoscroll', 'sync'],
    'adv:mesh_gradient': ['mesh', 'gradient', 'blur', 'background'],
    'adv:mesh_follow_intensity': ['mesh', 'intensity', 'saturation'],
    'adv:mesh_cover_color': ['mesh', 'cover', 'artwork', 'color'],
    'adv:ui_alpha_auto': ['opacity', 'alpha', 'auto', 'background', 'transparency'],
    'adv:clip_fx': ['clip', 'effects', 'panels', 'overflow'],
    'adv:albums': ['albums', 'home', 'library'],
    'adv:my_wave_ambient': ['ambient', 'light', 'glow', 'home'],
    'adv:page_glow_gradients': ['glow', 'gradient', 'playlist', 'artist', 'album'],
    'adv:my_wave': ['recommendations', 'mix', 'home', 'feed'],
    'adv:jump_back': ['recent', 'history', 'home', 'jump back'],
    'adv:fav_artists': ['artists', 'favorites', 'home'],
    'setting-home-layout': ['home', 'layout', 'grid', 'feed'],
    'adv:reduce_motion': ['motion', 'animation', 'accessibility', 'calm', 'reduced'],
    'adv:connected_audio': ['audio', 'editor', 'connected', 'dock'],
    'btn-open-css-editor': ['css', 'code', 'style', 'custom', 'monaco'],
    'btn-check-updates': ['update', 'version', 'upgrade', 'release', 'check'],
    'btn-settings-open-donate': ['donate', 'support', 'coffee', 'sponsor'],
    'btn-open-diagnostics-viewer': ['diagnostics', 'logs', 'fps', 'frame governor', 'debug'],
    'btn-open-analytics-from-settings': ['analytics', 'stats', 'listening', 'persona'],
    'ct-manager-themes': ['custom theme', 'css theme', 'import theme', 'stylesheet'],
    'ct-manager-plugins': ['plugin', 'extension', 'addon', 'script', 'js']
  };

  // Dedicated Audio modal deep-links (opens #audio-settings-modal without duplicating controls).
  const AUDIO_MODAL_LINKS = [
    {
      key: 'audio:hq-audio',
      tab: 'enhance',
      targetId: 'toggle-hq-audio',
      title: 'High Quality Audio Enhancer',
      groupTitle: 'Enhancer',
      description: 'Harmonic restoration and clarity processing in the Audio modal.',
      aliases: ['high quality', 'hq', 'enhancer', 'upscale', 'clarity', 'harmonic', 'restorer', 'enhance', 'audio']
    },
    {
      key: 'audio:hq-engine',
      tab: 'enhance',
      targetId: 'hq-engine-dropdown',
      title: 'Enhancer Engine & Sliders',
      groupTitle: 'Enhancer',
      description: 'Select restoration engine and tune vocal, air, and bass enhancement.',
      aliases: ['engine', 'vocal clarity', 'air', 'treble', 'enhancer bass', 'harmonic']
    },
    {
      key: 'audio:normalize',
      tab: 'enhance',
      targetId: 'toggle-normalize',
      title: 'Volume Normalization',
      groupTitle: 'Enhancer',
      description: 'Balance loudness evenly across tracks (volume leveling / replaygain style).',
      aliases: ['normalize', 'normalization', 'volume', 'loudness', 'replaygain', 'level', 'duck', 'balance']
    },
    {
      key: 'audio:spatial-8d',
      tab: 'enhance',
      targetId: 'card-spatial-8d',
      title: '8D Spatial Audio',
      groupTitle: 'Enhancer',
      description: 'Orbiting spatial stereo field with adjustable sweep speed and direction.',
      aliases: ['8d', 'spatial', 'surround', 'orbit', 'rotate', '3d audio', 'headphone']
    },
    {
      key: 'audio:speed',
      tab: 'tempo',
      targetId: 'slider-speed',
      title: 'Playback Speed',
      groupTitle: 'Speed & Pitch',
      description: 'Adjust playback tempo independently from pitch.',
      aliases: ['speed', 'tempo', 'fast', 'slow', 'rate', 'bpm']
    },
    {
      key: 'audio:speed-pitch',
      tab: 'tempo',
      targetId: 'slider-speed-pitch',
      title: 'Linked Speed & Pitch',
      groupTitle: 'Speed & Pitch',
      description: 'Classic tape/vinyl speed control moving tempo and pitch together.',
      aliases: ['speed', 'pitch', 'vinyl', 'tape', 'slowed', 'sped up']
    },
    {
      key: 'audio:pitch',
      tab: 'tempo',
      targetId: 'slider-pitch',
      title: 'Pitch Shift',
      groupTitle: 'Speed & Pitch',
      description: 'Transpose playback pitch in semitones.',
      aliases: ['pitch', 'key', 'transpose', 'semitone', 'octave']
    },
    {
      key: 'audio:gain',
      tab: 'tempo',
      targetId: 'slider-gain',
      title: 'Output Gain',
      groupTitle: 'Speed & Pitch',
      description: 'Pre-output volume boost or trim inside the Audio modal.',
      aliases: ['gain', 'volume', 'loudness', 'boost', 'preamp', 'db']
    },
    {
      key: 'audio:crossfeed',
      tab: 'effects',
      targetId: 'toggle-crossfeed',
      title: 'Crossfeed',
      groupTitle: 'Audio FX',
      description: 'Subtle stereo blending for comfortable headphone listening.',
      aliases: ['crossfeed', 'headphone', 'soundstage', 'stereo', 'fx', 'effect']
    },
    {
      key: 'audio:tube-warmth',
      tab: 'effects',
      targetId: 'toggle-tube-warmth',
      title: 'Tube Warmth',
      groupTitle: 'Audio FX',
      description: 'Warm analog-style saturation with drive and wet/dry mix.',
      aliases: ['tube warmth', 'warmth', 'analog', 'saturation', 'drive', 'fx', 'effect']
    },
    {
      key: 'audio:bass-enhancer',
      tab: 'effects',
      targetId: 'toggle-bass-enhancer',
      title: 'Bass Enhancer',
      groupTitle: 'Audio FX',
      description: 'Dynamic low-end punch with amount and cutoff frequency controls.',
      aliases: ['bass enhancer', 'bass', 'sub', 'low end', 'punch', 'boost', 'fx']
    },
    {
      key: 'audio:compressor',
      tab: 'effects',
      targetId: 'toggle-compressor',
      title: 'Compressor',
      groupTitle: 'Audio FX',
      description: 'Dynamic range control with threshold, ratio, attack, release, knee, and makeup gain.',
      aliases: ['compressor', 'dynamics', 'loudness', 'limiter', 'duck', 'threshold', 'ratio', 'fx']
    },
    {
      key: 'audio:center-vocal',
      tab: 'effects',
      targetId: 'toggle-center-vocal',
      title: 'Center Vocal Reduction',
      groupTitle: 'Audio FX',
      description: 'Attenuate centered vocals for instrumental or karaoke listening.',
      aliases: ['center vocal', 'vocal', 'karaoke', 'instrumental', 'remove vocals', 'mid side', 'fx']
    },
    {
      key: 'audio:play-pause-fade',
      tab: 'effects',
      targetId: 'toggle-play-pause-fade',
      title: 'Play/Pause Fade',
      groupTitle: 'Audio FX',
      description: 'Smooth volume fade duration when pausing or resuming playback.',
      aliases: ['play/pause fade', 'fade', 'pause', 'resume', 'smooth', 'volume', 'fx']
    },
    {
      key: 'audio:skip-silence',
      tab: 'effects',
      targetId: 'toggle-skip-silence',
      title: 'Skip Silences (Audio FX)',
      groupTitle: 'Audio FX',
      description: 'Automatically jump past silent intros, outros, and gaps.',
      aliases: ['skip silence', 'silence', 'gap', 'quiet', 'dead air']
    },
    {
      key: 'audio:reverb-echo-dist',
      tab: 'effects',
      targetId: 'slider-reverb',
      title: 'Reverb, Distortion & Echo',
      groupTitle: 'Audio FX',
      description: 'Creative ambience and delay sliders inside the Audio FX tab.',
      aliases: ['reverb', 'distortion', 'echo', 'delay', 'space', 'ambience', 'fx']
    },
    {
      key: 'audio:stems',
      tab: 'effects',
      targetId: 'stem-separation-panel',
      title: 'Stem Separation',
      groupTitle: 'Audio FX',
      description: 'Separate vocals and instrumental stems inside the Audio FX tab.',
      aliases: ['stem', 'stems', 'separation', 'isolate', 'vocals', 'drums', 'bass', 'instrumental']
    },
    {
      key: 'audio:eq',
      tab: 'eq',
      targetId: 'slider-eq-low',
      title: 'Equalizer (3-Band & 10-Band)',
      groupTitle: 'Equalizer',
      description: 'Shape low, mid, high, and 10-band graphic EQ presets.',
      aliases: ['equalizer', 'eq', 'graphic eq', 'bands', 'bass', 'mid', 'treble', 'preset']
    },
    {
      key: 'audio:peq-autoeq',
      tab: 'eq',
      targetId: 'eq-peq-autoeq-section',
      title: 'Parametric EQ & AutoEQ',
      groupTitle: 'Equalizer',
      description: 'Precision filter bands, preamp, curve editor, and headphone AutoEQ profiles.',
      aliases: ['peq', 'parametric', 'autoeq', 'auto eq', 'filter', 'q factor', 'preamp', 'headphone', 'eq']
    },
    {
      key: 'audio:sleep',
      tab: 'sleep',
      targetId: 'sleep-minutes-range',
      title: 'Sleep Timer',
      groupTitle: 'Sleep Timer',
      description: 'Stop playback after a number of minutes, at a clock time, or after N songs.',
      aliases: ['sleep', 'timer', 'bedtime', 'stop', 'minutes', 'songs', 'clock', 'schedule']
    }
  ];

  // Never read values from these controls or subtrees.
  const SECRET_SELECTOR = 'input[type="password"], #proxy-list-container, #proxy-input-url, #listenbrainz-token-input, #lastfm-modal, #integration-center-dialog';

  let registry = [];
  let countsByCat = new Map();
  let searchMode = false;
  let savedViewBeforeSearch = null;
  let highlightTimer = 0;
  let observerTimer = 0;
  let shellObserver = null;
  let isWindowsEnv = false;

  function detectWindows() {
    if (window.electronAPI && typeof window.electronAPI.isWindows === 'boolean') {
      return window.electronAPI.isWindows;
    }
    return /Windows/i.test(navigator.userAgent || '') || /Win/i.test(navigator.platform || '');
  }

  function foldText(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function buildFoldMap(text) {
    const src = String(text || '');
    const chars = [];
    const indexMap = [];
    for (let i = 0; i < src.length; i++) {
      const folded = src[i].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      for (let j = 0; j < folded.length; j++) {
        chars.push(folded[j]);
        indexMap.push(i);
      }
    }
    return { folded: chars.join(''), indexMap };
  }

  function appendHighlightedText(parent, text, tokens) {
    const raw = String(text || '');
    if (!raw) return;
    if (!tokens || !tokens.length) {
      parent.appendChild(document.createTextNode(raw));
      return;
    }

    const { folded, indexMap } = buildFoldMap(raw);
    const ranges = [];
    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];
      if (!tok) continue;
      let pos = 0;
      while (pos < folded.length) {
        const hit = folded.indexOf(tok, pos);
        if (hit === -1) break;
        const start = indexMap[hit];
        const lastIdx = indexMap[Math.min(hit + tok.length - 1, indexMap.length - 1)];
        const end = lastIdx + 1;
        ranges.push([start, end]);
        pos = hit + tok.length;
      }
    }

    if (!ranges.length) {
      parent.appendChild(document.createTextNode(raw));
      return;
    }

    ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [ranges[0].slice()];
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1];
      if (ranges[i][0] <= prev[1]) {
        if (ranges[i][1] > prev[1]) prev[1] = ranges[i][1];
      } else {
        merged.push(ranges[i].slice());
      }
    }

    let cursor = 0;
    for (let i = 0; i < merged.length; i++) {
      const [start, end] = merged[i];
      if (start > cursor) {
        parent.appendChild(document.createTextNode(raw.slice(cursor, start)));
      }
      const mark = document.createElement('mark');
      mark.className = 'settings-search-mark';
      mark.textContent = raw.slice(start, end);
      parent.appendChild(mark);
      cursor = end;
    }
    if (cursor < raw.length) {
      parent.appendChild(document.createTextNode(raw.slice(cursor)));
    }
  }

  function cleanText(el) {
    if (!el) return '';
    return String(el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function findRowKey(item) {
    if (item.id) return item.id;
    const advBtn = item.querySelector('[data-adv]');
    if (advBtn && advBtn.dataset.adv) return `adv:${advBtn.dataset.adv}`;
    const namedCtrl = item.querySelector('[id^="btn-"], [id^="slider-"], [id^="toggle-"], [id^="setting-"]');
    if (namedCtrl && namedCtrl.id) return namedCtrl.id;
    return '';
  }

  function extractRowTitle(item, catTitle) {
    const nameEl = item.querySelector('.setting-name');
    if (nameEl) {
      const clone = nameEl.cloneNode(true);
      clone.querySelectorAll('.badge-new, .beta-badge').forEach((b) => b.remove());
      const txt = cleanText(clone);
      if (txt) return txt;
    }
    const ctName = item.querySelector('.ct-name');
    if (ctName) return cleanText(ctName);
    const heading = item.querySelector('h3, h4, summary');
    if (heading) return cleanText(heading);
    return catTitle;
  }

  function extractRowDescription(item) {
    if (item.closest(SECRET_SELECTOR)) return '';
    const hint = item.querySelector('.setting-hint, .setting-desc, .ct-meta');
    if (hint && !hint.closest(SECRET_SELECTOR)) {
      const t = cleanText(hint);
      if (t) return t;
    }
    const top = item.querySelector('.setting-item-top');
    if (top) {
      const spans = top.querySelectorAll('span');
      for (let i = 0; i < spans.length; i++) {
        const sp = spans[i];
        if (sp.classList.contains('setting-name') || sp.classList.contains('setting-value')) continue;
        if (sp.closest(SECRET_SELECTOR) || sp.closest('.m3-dropdown') || sp.closest('button')) continue;
        const styleAttr = sp.getAttribute('style') || '';
        if (styleAttr.includes('--md-sys-color-outline')) {
          const t = cleanText(sp);
          if (t) return t;
        }
      }
    }
    return '';
  }

  function findGroupTitle(item, sec, catTitle) {
    if (item.dataset.settingsGroup) return item.dataset.settingsGroup;
    const det = item.closest('details');
    if (det) {
      const sum = det.querySelector('summary');
      if (sum) return cleanText(sum);
    }
    const grp = item.closest('.m3-group');
    if (grp) {
      let prev = grp.previousElementSibling;
      while (prev) {
        if (prev.classList && prev.classList.contains('settings-section-title')) {
          const t = cleanText(prev);
          if (t) return t;
        }
        if (prev.classList && prev.classList.contains('m3-group')) break;
        prev = prev.previousElementSibling;
      }
    }
    return catTitle;
  }

  function getAliasesFor(item, key) {
    const out = [];
    if (key && ALIASES[key]) out.push(...ALIASES[key]);
    if (item) {
      if (item.id && item.id !== key && ALIASES[item.id]) out.push(...ALIASES[item.id]);
      const adv = item.querySelector('[data-adv]');
      if (adv && ALIASES[`adv:${adv.dataset.adv}`]) out.push(...ALIASES[`adv:${adv.dataset.adv}`]);
      const innerBtns = item.querySelectorAll('[id]');
      for (let i = 0; i < innerBtns.length; i++) {
        const id = innerBtns[i].id;
        if (id !== key && ALIASES[id]) out.push(...ALIASES[id]);
      }
    }
    return [...new Set(out)];
  }

  function isElementHiddenByPlatform(item) {
    if (!item) return false;
    if (item.id === 'setting-win-media-keys' && !isWindowsEnv) return true;
    return false;
  }

  function buildRegistry() {
    isWindowsEnv = detectWindows();
    const view = document.getElementById('view-settings');
    if (!view) return [];

    const next = [];
    const nextCounts = new Map();
    const sections = view.querySelectorAll('.settings-section[data-cat]');

    sections.forEach((sec) => {
      const cat = sec.dataset.cat;
      if (!cat || cat === 'home') return;
      const meta = CATEGORY_MAP.get(cat) || { title: cat };
      const catTitle = meta.title;
      let count = 0;

      if (cat === 'custom-themes' || cat === 'plugins') {
        const head = sec.querySelector('.ct-head');
        const mgrKey = cat === 'custom-themes' ? 'ct-manager-themes' : 'ct-manager-plugins';
        const mgrDesc = cat === 'custom-themes'
          ? 'Add, toggle, preview, or remove custom CSS themes.'
          : 'Add, reload, open folder, enable, or remove JavaScript plugins.';
        const mgrAliases = ALIASES[mgrKey] || [];
        next.push({
          key: mgrKey,
          source: 'view',
          cat,
          catTitle,
          groupTitle: catTitle,
          title: cat === 'custom-themes' ? 'Manage Custom Themes' : 'Manage Plugins',
          description: mgrDesc,
          el: head || sec,
          badges: [],
          unavailable: false,
          aliases: mgrAliases,
          foldedTitle: foldText(cat === 'custom-themes' ? 'Manage Custom Themes' : 'Manage Plugins'),
          foldedDesc: foldText(mgrDesc),
          foldedAliases: mgrAliases.map(foldText),
          searchText: foldText(`${catTitle} ${mgrDesc} ${mgrAliases.join(' ')}`)
        });

        const cards = sec.querySelectorAll('.ct-card');
        cards.forEach((card, idx) => {
          const name = cleanText(card.querySelector('.ct-name')) || `${catTitle} ${idx + 1}`;
          const metaText = cleanText(card.querySelector('.ct-meta'));
          const entryAliases = cat === 'custom-themes' ? ['theme', 'css'] : ['plugin', 'extension'];
          next.push({
            key: `${cat}:card:${idx}`,
            source: 'view',
            cat,
            catTitle,
            groupTitle: catTitle,
            title: name,
            description: metaText,
            el: card,
            badges: [cat === 'custom-themes' ? 'Theme' : 'Plugin'],
            unavailable: false,
            aliases: entryAliases,
            foldedTitle: foldText(name),
            foldedDesc: foldText(metaText),
            foldedAliases: entryAliases,
            searchText: foldText(`${name} ${metaText} ${catTitle} ${entryAliases.join(' ')}`)
          });
          count++;
        });
        nextCounts.set(cat, count);
        return;
      }

      const items = sec.querySelectorAll('.setting-item');
      items.forEach((item, idx) => {
        if (item.closest('#settings-section-home') || item.closest('#settings-search-results')) return;
        const key = findRowKey(item) || `${cat}:item:${idx}`;
        const title = extractRowTitle(item, catTitle);
        const description = extractRowDescription(item);
        const groupTitle = findGroupTitle(item, sec, catTitle);
        const aliases = getAliasesFor(item, key);
        const badges = [];
        const unavailable = isElementHiddenByPlatform(item);

        if (item.id === 'setting-win-media-keys') badges.push('Windows');
        if (item.id === 'auto-save-profile-item') badges.push('Status');
        if (unavailable) badges.push('Unavailable on this OS');

        next.push({
          key,
          source: 'view',
          cat,
          catTitle,
          groupTitle,
          title,
          description,
          el: item,
          badges,
          unavailable,
          aliases,
          foldedTitle: foldText(title),
          foldedDesc: foldText(description),
          foldedAliases: aliases.map(foldText),
          searchText: foldText(`${title} ${description} ${catTitle} ${groupTitle} ${aliases.join(' ')}`)
        });
        count++;
      });

      nextCounts.set(cat, count);
    });

    // Append curated Audio modal deep-links (zero duplicated FX/Enhancer controls).
    AUDIO_MODAL_LINKS.forEach((link) => {
      const targetEl = document.getElementById(link.targetId);
      const unavailable = link.targetId === 'stem-separation-panel' && !targetEl;
      next.push({
        key: link.key,
        source: 'audio-modal',
        cat: 'audio-modal',
        tab: link.tab,
        targetId: link.targetId,
        catTitle: 'Audio Settings',
        groupTitle: link.groupTitle,
        title: link.title,
        description: link.description,
        el: targetEl || null,
        badges: unavailable ? ['Audio Modal', 'Optional'] : ['Audio Modal'],
        unavailable,
        aliases: link.aliases,
        foldedTitle: foldText(link.title),
        foldedDesc: foldText(link.description),
        foldedAliases: link.aliases.map(foldText),
        searchText: foldText(`${link.title} ${link.description} Audio Settings ${link.groupTitle} ${link.aliases.join(' ')}`)
      });
    });

    registry = next;
    countsByCat = nextCounts;
    syncCountsAndCards();
    return registry;
  }

  function formatCategoryCount(cat, count) {
    if (cat === 'custom-themes') return count === 1 ? '1 theme' : `${count} themes`;
    if (cat === 'plugins') return count === 1 ? '1 plugin' : `${count} plugins`;
    return count === 1 ? '1 setting' : `${count} settings`;
  }

  function syncCountsAndCards() {
    document.querySelectorAll('#view-settings [data-cat-count]').forEach((badge) => {
      const cat = badge.getAttribute('data-cat-count');
      if (!cat) return;
      const count = countsByCat.get(cat) || 0;
      badge.textContent = formatCategoryCount(cat, count);
    });

    const grid = document.getElementById('settings-overview-grid');
    if (!grid) return;
    if (!grid.children.length) {
      renderOverviewCards(grid);
    } else {
      grid.querySelectorAll('.settings-overview-card[data-target-cat]').forEach((card) => {
        const cat = card.getAttribute('data-target-cat');
        const countEl = card.querySelector('.settings-overview-card-count');
        if (countEl && cat) {
          countEl.textContent = formatCategoryCount(cat, countsByCat.get(cat) || 0);
        }
      });
    }
  }

  function createSvgIcon(pathMarkup, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 20));
    svg.setAttribute('height', String(size || 20));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = pathMarkup;
    return svg;
  }

  function renderOverviewCards(grid) {
    grid.textContent = '';
    CATEGORY_META.forEach((meta) => {
      if (meta.id === 'home') return;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'settings-overview-card';
      card.setAttribute('data-target-cat', meta.id);

      const top = document.createElement('div');
      top.className = 'settings-overview-card-top';

      const iconWrap = document.createElement('span');
      iconWrap.className = 'settings-overview-card-icon';
      iconWrap.appendChild(createSvgIcon(meta.iconPath, 19));

      const countEl = document.createElement('span');
      countEl.className = 'settings-overview-card-count';
      countEl.textContent = formatCategoryCount(meta.id, countsByCat.get(meta.id) || 0);

      top.appendChild(iconWrap);
      top.appendChild(countEl);

      const title = document.createElement('span');
      title.className = 'settings-overview-card-title';
      title.textContent = meta.title;

      const desc = document.createElement('span');
      desc.className = 'settings-overview-card-desc';
      desc.textContent = meta.description;

      card.appendChild(top);
      card.appendChild(title);
      card.appendChild(desc);

      card.addEventListener('click', () => {
        if (typeof window.showSettingsCategory === 'function') {
          window.showSettingsCategory(meta.id);
        }
      });

      grid.appendChild(card);
    });
  }

  function countActiveAudioFx() {
    const toggleIds = [
      'toggle-hq-audio',
      'toggle-normalize',
      'toggle-spatial-8d',
      'toggle-crossfeed',
      'toggle-tube-warmth',
      'toggle-bass-enhancer',
      'toggle-compressor',
      'toggle-center-vocal',
      'toggle-play-pause-fade',
      'toggle-skip-silence',
      'toggle-peq-enabled'
    ];
    let active = 0;
    for (let i = 0; i < toggleIds.length; i++) {
      const node = document.getElementById(toggleIds[i]);
      if (node && (node.classList.contains('active') || node.getAttribute('aria-checked') === 'true')) {
        active++;
      }
    }
    const sliderIds = ['slider-reverb', 'slider-distortion', 'slider-echo'];
    for (let i = 0; i < sliderIds.length; i++) {
      const slider = document.getElementById(sliderIds[i]);
      if (slider && Number(slider.value) > 0) active++;
    }
    return active;
  }

  function getSafeAccountStatus() {
    // Only emit coarse non-secret status words (never raw account strings or credentials).
    const syncBtn = document.getElementById('btn-toggle-cloud-sync');
    const syncOn = Boolean(syncBtn && syncBtn.classList.contains('active'));
    const statusEl = document.getElementById('settings-ytm-account-status');
    const raw = statusEl ? cleanText(statusEl).toLowerCase() : '';
    const connected = raw.includes('connected') && !raw.includes('not connected') && !raw.includes('disconnected');
    if (connected && syncOn) return 'Connected · Sync on';
    if (connected) return 'Connected';
    if (syncOn) return 'Sync enabled';
    return 'Not connected';
  }

  function updateOverviewStatus() {
    const verEl = document.getElementById('settings-status-version');
    if (verEl) {
      const aboutVer = document.getElementById('about-version');
      const rawVer = aboutVer ? cleanText(aboutVer).replace(/^version\s*/i, '').trim() : '';
      verEl.textContent = rawVer ? `v${rawVer.replace(/^v/i, '')}` : '—';
    }

    const fxEl = document.getElementById('settings-status-fx');
    if (fxEl) {
      const fxCount = countActiveAudioFx();
      fxEl.textContent = fxCount === 0 ? 'None active' : `${fxCount} active`;
    }

    const themeEl = document.getElementById('settings-status-theme');
    if (themeEl) {
      const mode = document.body.classList.contains('light') ? 'Light' : 'Dark';
      const seasonal = document.body.classList.contains('holiday-on') || document.body.classList.contains('tet-on');
      themeEl.textContent = seasonal ? `${mode} · Seasonal` : mode;
    }

    const accEl = document.getElementById('settings-status-account');
    if (accEl) {
      accEl.textContent = getSafeAccountStatus();
    }
  }

  function getActiveNavCat() {
    const btn = document.querySelector('#settings-nav .settings-nav-btn.active');
    return btn && btn.dataset.cat ? btn.dataset.cat : 'home';
  }

  function getPane() {
    return document.querySelector('#view-settings .settings-pane');
  }

  function getSearchInput() {
    return document.getElementById('settings-search-input');
  }

  function getSearchClearBtn() {
    return document.getElementById('btn-settings-search-clear');
  }

  function getSearchResultsEl() {
    return document.getElementById('settings-search-results');
  }

  function syncClearBtn(hasText) {
    const clearBtn = getSearchClearBtn();
    if (clearBtn) {
      clearBtn.classList.toggle('hidden', !hasText);
    }
  }

  function scoreEntry(entry, foldedQuery, tokens) {
    for (let i = 0; i < tokens.length; i++) {
      if (!entry.searchText.includes(tokens[i])) return 0;
    }
    let score = 10;
    if (entry.foldedTitle === foldedQuery) score += 100;
    else if (entry.foldedTitle.startsWith(foldedQuery)) score += 70;
    else if (entry.foldedTitle.includes(foldedQuery)) score += 45;

    if (entry.foldedAliases.some((a) => a === foldedQuery)) score += 40;
    else if (entry.foldedAliases.some((a) => a.includes(foldedQuery))) score += 20;

    if (entry.foldedDesc.includes(foldedQuery)) score += 12;
    if (entry.unavailable) score -= 5;
    return score;
  }

  function pulseTarget(target) {
    if (!target) return;
    document.querySelectorAll('.settings-target-highlight').forEach((node) => {
      node.classList.remove('settings-target-highlight');
    });
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = 0;
    }
    target.classList.add('settings-target-highlight');
    highlightTimer = setTimeout(() => {
      target.classList.remove('settings-target-highlight');
      highlightTimer = 0;
    }, 1850);
  }

  function ensureAncestorsOpen(target) {
    if (!target) return;
    let node = target;
    while (node && node !== document.body) {
      if (node.tagName === 'DETAILS' && !node.open) {
        node.open = true;
      }
      if (node.id === 'adv-collapsible-wrapper' && !node.classList.contains('is-open')) {
        const advBtn = document.getElementById('btn-toggle-adv-section');
        if (advBtn) {
          advBtn.click();
        } else {
          node.classList.add('is-open');
        }
      }
      node = node.parentElement;
    }
  }

  function navigateToAudioModalTarget(entry) {
    const openBtn = document.getElementById('btn-open-settings');
    if (openBtn && typeof openBtn.click === 'function') {
      const modal = document.getElementById('audio-settings-modal');
      const modalOpen = Boolean(modal && modal.classList.contains('visible'));
      const connectedOpen = Boolean(document.querySelector('.audio-menu-card.connected-editor:not(.connected-closing)'));
      if (!modalOpen && !connectedOpen) {
        openBtn.click();
      }
    }
    requestAnimationFrame(() => {
      setTimeout(() => {
        const tabBtn = document.querySelector(`.audio-menu-card .audio-tab[data-audio-tab="${entry.tab}"], #audio-settings-modal .audio-tab[data-audio-tab="${entry.tab}"]`);
        if (tabBtn && typeof tabBtn.click === 'function') tabBtn.click();

        setTimeout(() => {
          const target = document.getElementById(entry.targetId);
          if (!target) return;
          const card = target.closest('.setting-item, .fx-card, .glass-control-card, .peq-card') || target;
          if (typeof card.scrollIntoView === 'function') {
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
          pulseTarget(card);
        }, 60);
      }, 40);
    });
  }

  function navigateToEntry(entry, event) {
    if (!entry) return;
    if (entry.source === 'audio-modal' && event && typeof event.stopPropagation === 'function') {
      event.stopPropagation();
    }
    exitSearchMode(true);
    const input = getSearchInput();
    if (input) input.value = '';
    syncClearBtn(false);

    if (entry.source === 'audio-modal') {
      navigateToAudioModalTarget(entry);
      return;
    }

    if (typeof window.showSettingsCategory === 'function') {
      window.showSettingsCategory(entry.cat);
    }

    requestAnimationFrame(() => {
      const target = entry.el;
      if (!target) return;
      ensureAncestorsOpen(target);
      setTimeout(() => {
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        pulseTarget(target);
      }, 60);
    });
  }

  function renderSearchResults(rawQuery, tokens, matches) {
    const host = getSearchResultsEl();
    if (!host) return;
    host.textContent = '';

    const head = document.createElement('div');
    head.className = 'settings-search-results-head';

    const count = document.createElement('div');
    count.className = 'settings-search-results-count';
    count.textContent = matches.length === 1
      ? `1 result for "${rawQuery}"`
      : `${matches.length} results for "${rawQuery}"`;

    const clearAction = document.createElement('button');
    clearAction.type = 'button';
    clearAction.className = 'btn-outline-pill settings-search-reset-btn';
    clearAction.textContent = 'Clear search';
    clearAction.addEventListener('click', () => clearSearch(false));

    head.appendChild(count);
    head.appendChild(clearAction);
    host.appendChild(head);

    if (!matches.length) {
      const empty = document.createElement('div');
      empty.className = 'settings-search-empty';

      const emptyTitle = document.createElement('div');
      emptyTitle.className = 'settings-search-empty-title';
      emptyTitle.textContent = `No settings found for "${rawQuery}"`;

      const emptySub = document.createElement('div');
      emptySub.className = 'settings-search-empty-sub';
      emptySub.textContent = 'Try broader terms like quality, theme, lyrics, proxy, cache, or equalizer.';

      const emptyBtn = document.createElement('button');
      emptyBtn.type = 'button';
      emptyBtn.className = 'btn-pill-primary';
      emptyBtn.textContent = 'Clear search';
      emptyBtn.addEventListener('click', () => clearSearch(false));

      empty.appendChild(emptyTitle);
      empty.appendChild(emptySub);
      empty.appendChild(emptyBtn);
      host.appendChild(empty);
      return;
    }

    const groups = new Map();
    matches.forEach(({ entry, score }) => {
      const gKey = entry.catTitle;
      if (!groups.has(gKey)) groups.set(gKey, { title: gKey, maxScore: score, items: [] });
      const g = groups.get(gKey);
      if (score > g.maxScore) g.maxScore = score;
      g.items.push(entry);
    });

    const orderedGroups = [...groups.values()].sort((a, b) => b.maxScore - a.maxScore);
    orderedGroups.forEach((group) => {
      const groupWrap = document.createElement('div');
      groupWrap.className = 'settings-search-group';

      const groupHead = document.createElement('div');
      groupHead.className = 'settings-search-group-title';
      groupHead.textContent = group.title;

      const list = document.createElement('div');
      list.className = 'settings-search-group-list';

      group.items.forEach((entry) => {
        const hit = document.createElement('button');
        hit.type = 'button';
        hit.className = 'settings-search-hit';

        const main = document.createElement('div');
        main.className = 'settings-search-hit-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'settings-search-hit-title-row';

        const titleEl = document.createElement('span');
        titleEl.className = 'settings-search-hit-title';
        appendHighlightedText(titleEl, entry.title, tokens);
        titleRow.appendChild(titleEl);

        if (entry.badges && entry.badges.length) {
          entry.badges.forEach((badgeText) => {
            const badge = document.createElement('span');
            badge.className = 'settings-search-badge' + (entry.unavailable ? ' is-muted' : '');
            badge.textContent = badgeText;
            titleRow.appendChild(badge);
          });
        }

        const crumb = document.createElement('div');
        crumb.className = 'settings-search-hit-crumb';
        const crumbText = entry.groupTitle && entry.groupTitle !== entry.catTitle
          ? `${entry.catTitle} › ${entry.groupTitle}`
          : entry.catTitle;
        appendHighlightedText(crumb, crumbText, tokens);

        main.appendChild(titleRow);
        main.appendChild(crumb);

        if (entry.description) {
          const desc = document.createElement('div');
          desc.className = 'settings-search-hit-desc';
          appendHighlightedText(desc, entry.description, tokens);
          main.appendChild(desc);
        }

        const arrow = document.createElement('span');
        arrow.className = 'settings-search-hit-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '→';

        hit.appendChild(main);
        hit.appendChild(arrow);
        hit.addEventListener('click', (e) => navigateToEntry(entry, e));
        list.appendChild(hit);
      });

      groupWrap.appendChild(groupHead);
      groupWrap.appendChild(list);
      host.appendChild(groupWrap);
    });
  }

  function enterSearchMode() {
    if (searchMode) return;
    const pane = getPane();
    savedViewBeforeSearch = {
      cat: getActiveNavCat(),
      scrollTop: pane ? pane.scrollTop : 0
    };
    searchMode = true;
    const view = document.getElementById('view-settings');
    if (view) view.classList.add('is-searching');
    const results = getSearchResultsEl();
    if (results) results.classList.remove('hidden');
  }

  function exitSearchMode(skipRestore) {
    if (!searchMode) {
      const results = getSearchResultsEl();
      if (results) results.classList.add('hidden');
      return;
    }
    searchMode = false;
    const view = document.getElementById('view-settings');
    if (view) view.classList.remove('is-searching');
    const results = getSearchResultsEl();
    if (results) results.classList.add('hidden');

    const prev = savedViewBeforeSearch;
    savedViewBeforeSearch = null;
    if (!skipRestore && prev) {
      if (typeof window.showSettingsCategory === 'function') {
        window.showSettingsCategory(prev.cat, { preserveScroll: true });
      }
      requestAnimationFrame(() => {
        const pane = getPane();
        if (pane) pane.scrollTop = prev.scrollTop || 0;
      });
    }
  }

  function handleSearchInput(rawValue) {
    const rawQuery = String(rawValue || '').trim();
    syncClearBtn(rawQuery.length > 0);
    if (!rawQuery) {
      exitSearchMode(false);
      return;
    }

    if (!registry.length) buildRegistry();
    enterSearchMode();

    const foldedQuery = foldText(rawQuery);
    const tokens = foldedQuery.split(/\s+/).filter(Boolean);
    const matches = [];
    for (let i = 0; i < registry.length; i++) {
      const entry = registry[i];
      const score = scoreEntry(entry, foldedQuery, tokens);
      if (score > 0) matches.push({ entry, score });
    }
    matches.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
    renderSearchResults(rawQuery, tokens, matches);

    const pane = getPane();
    if (pane) pane.scrollTop = 0;
  }

  function clearSearch(skipRestore) {
    const input = getSearchInput();
    if (input) input.value = '';
    syncClearBtn(false);
    exitSearchMode(!!skipRestore);
  }

  function syncNavAria(activeCat) {
    document.querySelectorAll('#settings-nav .settings-nav-btn').forEach((btn) => {
      const isAct = btn.dataset.cat === activeCat;
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
      if (isAct) {
        btn.setAttribute('aria-current', 'page');
        btn.setAttribute('tabindex', '0');
      } else {
        btn.removeAttribute('aria-current');
        btn.setAttribute('tabindex', '-1');
      }
    });
  }

  function maybeAutoOpenAdvancedOnFirstVisit() {
    const advBtn = document.getElementById('btn-toggle-adv-section');
    const advWrapper = document.getElementById('adv-collapsible-wrapper');
    if (!advBtn || !advWrapper) return;
    let pref = null;
    try { pref = localStorage.getItem('eclipse_adv_open'); } catch (_) {}
    if (pref === null && !advWrapper.classList.contains('is-open')) {
      advWrapper.classList.add('is-open');
      advBtn.classList.add('is-open');
    }
    advBtn.setAttribute('aria-expanded', advWrapper.classList.contains('is-open') ? 'true' : 'false');
  }

  function onCategoryChanged(cat) {
    syncNavAria(cat);
    if (cat === 'home') {
      if (!registry.length) buildRegistry();
      else syncCountsAndCards();
      updateOverviewStatus();
    } else if (cat === 'advanced') {
      maybeAutoOpenAdvancedOnFirstVisit();
    }
    const advBtn = document.getElementById('btn-toggle-adv-section');
    const advWrapper = document.getElementById('adv-collapsible-wrapper');
    if (advBtn && advWrapper) {
      advBtn.setAttribute('aria-expanded', advWrapper.classList.contains('is-open') ? 'true' : 'false');
    }
  }

  function isModalOrOverlayOpen() {
    return Boolean(document.querySelector('.modal-backdrop.visible, #css-editor:not(.hidden), #update-modal:not(.hidden)'));
  }

  function isEditableElement(node) {
    if (!node) return false;
    const tag = (node.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable;
  }

  function wireControls() {
    const clearBtn = getSearchClearBtn();
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        clearSearch(false);
        const input = getSearchInput();
        if (input) input.focus();
      });
    }

    document.querySelectorAll('[data-settings-back-home]').forEach((btn) => {
      btn.addEventListener('click', () => {
        clearSearch(true);
        if (typeof window.showSettingsCategory === 'function') {
          window.showSettingsCategory('home');
        }
      });
    });

    document.querySelectorAll('[data-settings-quick]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const action = btn.getAttribute('data-settings-quick');
        if (action === 'audio') {
          e.stopPropagation();
          const trigger = document.getElementById('btn-open-settings');
          if (trigger && typeof trigger.click === 'function') trigger.click();
        } else if (action === 'updates') {
          if (typeof window.showSettingsCategory === 'function') window.showSettingsCategory('about');
          const checkBtn = document.getElementById('btn-check-updates');
          if (checkBtn && typeof checkBtn.click === 'function') checkBtn.click();
        } else if (action && typeof window.showSettingsCategory === 'function') {
          window.showSettingsCategory(action);
        }
      });
    });

    const launchAudioBtn = document.getElementById('btn-settings-open-audio-modal');
    if (launchAudioBtn) {
      launchAudioBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const trigger = document.getElementById('btn-open-settings');
        if (trigger && typeof trigger.click === 'function') trigger.click();
      });
    }

    const advBtn = document.getElementById('btn-toggle-adv-section');
    const advWrapper = document.getElementById('adv-collapsible-wrapper');
    if (advBtn && advWrapper) {
      advBtn.addEventListener('click', () => {
        requestAnimationFrame(() => {
          advBtn.setAttribute('aria-expanded', advWrapper.classList.contains('is-open') ? 'true' : 'false');
        });
      });
    }

    // Roving keyboard navigation on #settings-nav tablist.
    const nav = document.getElementById('settings-nav');
    if (nav) {
      nav.addEventListener('keydown', (e) => {
        const btn = e.target.closest('.settings-nav-btn');
        if (!btn) return;
        const buttons = [...nav.querySelectorAll('.settings-nav-btn')];
        const idx = buttons.indexOf(btn);
        if (idx === -1) return;
        let targetIdx = -1;
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') targetIdx = (idx + 1) % buttons.length;
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') targetIdx = (idx - 1 + buttons.length) % buttons.length;
        else if (e.key === 'Home') targetIdx = 0;
        else if (e.key === 'End') targetIdx = buttons.length - 1;

        if (targetIdx >= 0) {
          e.preventDefault();
          buttons[targetIdx].focus();
        }
      });
    }

    // Global Settings shortcuts (active only when #view-settings is open & no modal covers it).
    document.addEventListener('keydown', (e) => {
      const view = document.getElementById('view-settings');
      if (!view || !view.classList.contains('active')) return;
      if (isModalOrOverlayOpen()) return;

      const input = getSearchInput();
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        if (input) {
          e.preventDefault();
          input.focus();
          if (typeof input.select === 'function') input.select();
        }
        return;
      }

      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableElement(document.activeElement)) {
        if (input) {
          e.preventDefault();
          input.focus();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (searchMode || (input && input.value.trim())) {
          e.preventDefault();
          clearSearch(false);
          if (input && document.activeElement === input) input.blur();
          return;
        }
        const activeCat = getActiveNavCat();
        if (activeCat && activeCat !== 'home') {
          e.preventDefault();
          if (typeof window.showSettingsCategory === 'function') {
            window.showSettingsCategory('home');
          }
        }
      }
    });
  }

  function observeDynamicSettings() {
    const pane = getPane();
    if (!pane || typeof MutationObserver !== 'function') return;
    if (shellObserver) shellObserver.disconnect();
    shellObserver = new MutationObserver((mutations) => {
      let relevant = false;
      for (let i = 0; i < mutations.length; i++) {
        const target = mutations[i].target;
        if (!target || typeof target.closest !== 'function') continue;
        if (target.closest('#settings-search-results') || target.closest('#settings-section-home')) continue;
        if (mutations[i].addedNodes.length || mutations[i].removedNodes.length) {
          relevant = true;
          break;
        }
      }
      if (!relevant) return;
      if (observerTimer) clearTimeout(observerTimer);
      observerTimer = setTimeout(() => {
        observerTimer = 0;
        buildRegistry();
        updateOverviewStatus();
      }, 120);
    });
    shellObserver.observe(pane, { childList: true, subtree: true });
  }

  function bootstrap() {
    wireControls();
    buildRegistry();
    updateOverviewStatus();
    observeDynamicSettings();
    const initialCat = getActiveNavCat();
    syncNavAria(initialCat);
    if (initialCat === 'home') {
      updateOverviewStatus();
    }
  }

  window.EclipseSettingsShell = {
    CATEGORY_META,
    buildRegistry,
    getRegistry: () => registry.slice(),
    handleSearchInput,
    clearSearch,
    exitSearchMode,
    onCategoryChanged,
    updateOverviewStatus,
    navigateToKey(key) {
      if (!registry.length) buildRegistry();
      const hit = registry.find((entry) => entry.key === key);
      if (hit) navigateToEntry(hit);
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})();
