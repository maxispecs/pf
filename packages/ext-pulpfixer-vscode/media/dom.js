// The one DOM helper of the Repo Settings page. Loaded first: the other scripts hang off `window.PF`.
// Plain DOM only: the page runs under a strict CSP (no inline styles/scripts), so styles are applied
// through the CSSOM and text via textContent.
(function () {
	'use strict';

	function h(tag, props, ...children) {
		const el = document.createElement(tag);
		for (const [key, value] of Object.entries(props || {})) {
			if (value === undefined || value === null || value === false) {
				continue;
			}
			if (key === 'class') {
				el.className = value;
			} else if (key === 'style') {
				for (const [prop, v] of Object.entries(value)) {
					el.style.setProperty(prop, v);
				}
			} else if (key.startsWith('on')) {
				el.addEventListener(key.slice(2).toLowerCase(), value);
			} else if (key === 'text') {
				el.textContent = value;
			} else {
				el.setAttribute(key, value === true ? '' : String(value));
			}
		}
		for (const child of children.flat()) {
			if (child === undefined || child === null || child === false) {
				continue;
			}
			el.append(child.nodeType ? child : document.createTextNode(String(child)));
		}
		return el;
	}

	window.PF = { h };
})();
