// Builds the static site from content/projects.json.
// Run: node build.mjs  (no dependencies). Output is committed, so Netlify just serves the folder.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const SITE = 'https://mymymy.co.uk';
const NAME = 'Matthew Watson Young';
const EMAIL = 'matt@mymymy.co.uk';
const { projects } = JSON.parse(readFileSync('content/projects.json', 'utf8'));

const esc = (s = '') => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// Keep the last two words together so headings never end on a lone word.
const nobreak = s => esc(s).replace(/ (\S+)$/, '&nbsp;$1');

function layout({ title, description, path, body, page }) {
  const full = title ? `${title} — ${NAME}` : `${NAME} — Art direction and book design`;
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>${esc(full)}</title>
	<meta name="description" content="${esc(description)}">
	<link rel="canonical" href="${SITE}${path}">
	<meta property="og:type" content="website">
	<meta property="og:title" content="${esc(full)}">
	<meta property="og:description" content="${esc(description)}">
	<meta property="og:url" content="${SITE}${path}">
	<meta name="twitter:card" content="summary_large_image">
	<link rel="preconnect" href="https://fonts.googleapis.com">
	<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
	<link href="https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,300..600;1,6..72,300..600&family=Inter+Tight:wght@400;500&display=swap" rel="stylesheet">
	<link rel="stylesheet" href="/style/site.css">
${body.includes('data-book') ? `	<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js","three/addons/":"https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/"}}</script>
	<script type="module" src="/scripts/books.js"></script>
` : ''}</head>
<body class="page-${page}">
	<a class="skip" href="#main">Skip to content</a>
	<header class="site-header">
		<a class="wordmark" href="/">${NAME}</a>
		<nav aria-label="Main">
			<a href="/#work"${page === 'project' ? ' aria-current="true"' : ''}>Work</a>
			<a href="/about/"${page === 'about' ? ' aria-current="page"' : ''}>About</a>
			<a href="mailto:${EMAIL}">Contact</a>
		</nav>
	</header>
	<main id="main">
${body}
	</main>
	<footer class="site-footer">
		<p class="footer-cta">Commissions, roles and&nbsp;conversations:</p>
		<p class="footer-mail"><a href="mailto:${EMAIL}">${EMAIL}</a></p>
		<p class="footer-small">© ${new Date().getFullYear()} ${NAME}</p>
	</footer>
</body>
</html>
`;
}

// A real image if the project has one; otherwise a typeset stand-in in the project's colours.
function figure(img, p, { eager = false, sizes = '100vw' } = {}) {
  const style = `--ratio:${img.ratio || '4/3'};--tint:${p.tint};--cover:${p.cover};--cover-ink:${p.ink}`;
  if (img.src) {
    return `<figure class="media" style="${style}"><img src="${esc(img.src)}" alt="${esc(img.alt)}" sizes="${sizes}" ${eager ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async"></figure>`;
  }
  const kind = img.kind || 'cover';
  let inner, book = '';
  if (kind === 'cover') {
    const of = p => ({ title: p.title, publisher: p.publisher, cover: p.cover, ink: p.ink, tint: p.tint, ...p.book });
    const data = { ...of(p), ...(img.book || {}) };
    // Several books together: each a project, by its slug, or a book's settings.
    if (data.books) data.books = data.books.map(b => {
      if (typeof b !== 'string') return b;
      const other = projects.find(x => x.slug === b);
      if (!other) throw new Error(`${p.slug}: no project "${b}" to show in a set of books`);
      return of(other);
    });
    book = ` data-book="${esc(JSON.stringify(data))}"`;
  }
  if (kind === 'spread') {
    inner = `<div class="ph-spread"><div class="ph-page"><span class="ph-run">${esc(p.title)}</span><i></i><i></i><i></i><i></i><i></i></div><div class="ph-page ph-page--image"></div></div>`;
  } else if (kind === 'detail') {
    inner = `<div class="ph-detail"><span>${esc(p.title)}</span></div>`;
  } else {
    inner = `<div class="ph-book"><span class="ph-title">${esc(p.title)}</span><span class="ph-imprint">${esc(p.publisher)}</span></div>`;
  }
  const hasArt = kind === 'cover' && (img.book?.coverSrc || p.book?.coverSrc || img.book?.wrapSrc || p.book?.wrapSrc || img.book?.books);
  const note = hasArt ? '' : `<figcaption class="ph-note">${kind === 'cover' ? 'Cover art to come' : `${esc(img.alt)} · image to come`}</figcaption>`;
  return `<figure class="media ph ph--${kind}" style="${style}"${book} role="img" aria-label="${esc(img.alt)}${hasArt ? '' : ' (placeholder)'}">${inner}${note}</figure>`;
}

function card(p, i) {
  return `			<article class="card card--${p.size || 'small'}${p.draft ? ' is-draft' : ''}">
				<a href="/work/${p.slug}/">
					${figure(p.images[0], p, { eager: i < 2, sizes: p.size === 'large' ? '(min-width: 900px) 66vw, 100vw' : '(min-width: 900px) 40vw, 100vw' })}
					<h3 class="card-title">${nobreak(p.title)}</h3>
					<p class="card-meta"><span>${esc(p.publisher)}</span><span>${esc(p.year)}</span><span>${esc(p.role)}</span></p>
				</a>
			</article>`;
}

function home() {
  const body = `		<section class="hero">
			<h1 class="hero-statement">Art direction and design for books and other printed&nbsp;matter.</h1>
			<div class="hero-aside">
				<p>${NAME} is Head of&nbsp;Design at Thames &amp;&nbsp;Hudson, leading a large team of designers and art directors on some of the best arts and visual culture books in the&nbsp;business.</p>
				<p>Before that, Penguin Random House: Junior Designer through to Head of Design for Illustrated&nbsp;Books.</p>
			</div>
		</section>

		<section class="work" id="work" aria-labelledby="work-heading">
			<h2 class="section-label" id="work-heading">Selected work</h2>
			<div class="grid">
${projects.map(card).join('\n')}
			</div>
		</section>

		<section class="intro-more">
			<p class="lede">From type-only paperback covers to 500-page illustrated hardbacks, and the teams that make&nbsp;them.</p>
			<a class="arrow-link" href="/about/">About and experience</a>
		</section>`;
  return layout({ title: '', description: `${NAME} is an art director and book designer, Head of Design at Thames & Hudson.`, path: '/', body, page: 'home' });
}

function projectPage(p, i) {
  const next = projects[(i + 1) % projects.length];
  const [first, ...rest] = p.images;
  // Group consecutive "pair" images into two-up rows.
  const rows = [];
  for (const img of rest) {
    const last = rows[rows.length - 1];
    if (img.pair && last && last.pair && last.items.length < 2) last.items.push(img);
    else rows.push({ pair: !!img.pair, items: [img] });
  }
  const gallery = rows.map(r => r.pair
    ? `<div class="gallery-row gallery-row--pair">${r.items.map(img => figure(img, p, { sizes: '(min-width: 900px) 50vw, 100vw' })).join('')}</div>`
    : `<div class="gallery-row">${figure(r.items[0], p)}</div>`).join('\n\t\t\t');

  const body = `		<article class="project${p.draft ? ' is-draft' : ''}">
			<header class="project-head">
				<p class="section-label"><a href="/#work">Work</a> / ${esc(p.publisher)}</p>
				<h1 class="project-title">${nobreak(p.title)}</h1>
				<p class="project-summary">${esc(p.summary)}</p>
			</header>
			<div class="gallery-row gallery-row--lead">${figure(first, p, { eager: true })}</div>
			<div class="project-text">
				<div class="project-body">${p.body.map(t => `<p>${esc(t)}</p>`).join('')}</div>
				<dl class="colophon">${p.colophon.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
			</div>
			${gallery}
		</article>
		<nav class="next" aria-label="Next project">
			<a href="/work/${next.slug}/"><span class="section-label">Next</span><span class="next-title">${nobreak(next.title)}</span></a>
		</nav>`;
  return layout({ title: p.title, description: p.summary, path: `/work/${p.slug}/`, body, page: 'project' });
}

function about() {
  const body = `		<section class="about">
			<h1 class="about-statement">I make books that people want to pick up, and lead the teams that make&nbsp;them.</h1>
			<div class="about-cols">
				<div class="about-body">
					<p>${NAME} is a visual communicator specialising in the art direction and design of books and other printed matter, with a particular love of typography and an obsession with craft and detail.</p>
					<p>In 2023 he became Head of Design at Thames &amp; Hudson, leading a large team of designers and art directors across the list of arts and visual culture books.</p>
					<p>Before that he spent his career at Penguin Random House, starting as a Junior Designer and working his way up to Head of Design for Illustrated Books, with covers and books for Penguin Classics, Pelican and Penguin.</p>
				</div>
				<div class="cv">
					<h2 class="section-label">Experience</h2>
					<ol class="cv-list">
						<li><span class="cv-years">2023–now</span><span class="cv-role">Head of Design</span><span class="cv-org">Thames &amp; Hudson</span></li>
						<li><span class="cv-years">to 2023</span><span class="cv-role">Head of Design, Illustrated Books</span><span class="cv-org">Penguin Random House</span></li>
						<li><span class="cv-years">Earlier</span><span class="cv-role">Junior Designer onwards</span><span class="cv-org">Penguin Random House</span></li>
					</ol>
					<h2 class="section-label">Contact</h2>
					<p class="cv-contact"><a href="mailto:${EMAIL}">${EMAIL}</a></p>
				</div>
			</div>
		</section>`;
  return layout({ title: 'About', description: `About ${NAME}, Head of Design at Thames & Hudson.`, path: '/about/', body, page: 'about' });
}

const write = (file, html) => { mkdirSync(file.replace(/\/[^/]+$/, ''), { recursive: true }); writeFileSync(file, html); };
write('./index.html', home());
write('./about/index.html', about());
projects.forEach((p, i) => write(`./work/${p.slug}/index.html`, projectPage(p, i)));
console.log(`Built home, about and ${projects.length} project pages.`);
