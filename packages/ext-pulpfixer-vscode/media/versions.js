// Webview script for the Versions view of Source Control. Strict CSP: no inline styles, DOM APIs only.
(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const root = document.getElementById('card');
	const post = message => vscode.postMessage(message);

	function show(state) {
		vscode.setState(state);
		const section = window.bgToneVersions.render(state && state.versions, post, false);
		// Unchanged state reuses the element already on the page. Replacing it would drop the scroll position.
		if (section && section.parentNode === root && root.firstChild === section && !section.nextSibling) {
			return;
		}
		const y = window.scrollY || 0;
		root.replaceChildren(...(section ? [section] : []));
		if (typeof window.scrollTo === 'function') {
			window.scrollTo(0, y);
			// render() puts the filter focus back in a microtask, and focusing that field scrolls its layout
			// position (the top of the page) into view even while the bar is sticky. Restore after that.
			queueMicrotask(() => window.scrollTo(0, y));
		}
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (message && message.type === 'state') {
			show(message.state);
		}
	});

	// The last list this page drew shows at once; the fresh one replaces it when the extension answers.
	const saved = vscode.getState();
	if (saved && typeof saved === 'object') {
		show(saved);
	}
	post({ type: 'ready' });
})();
