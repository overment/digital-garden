// Shared by the site build and the newsletter confirmation page.

/** A small page that is not a note. Search engines must not list it. */
export const plainPage = (title: string, text: string, after = '') => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>:root{color-scheme:light dark}body{font:1rem/1.6 system-ui,sans-serif;max-width:36rem;margin:20vh auto;padding:0 1rem}</style>
</head>
<body>
<h1>${title}</h1>
<p>${text}</p>${after}
</body>
</html>
`
