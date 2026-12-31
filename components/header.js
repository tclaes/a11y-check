import { LitElement, html, css } from 'https://cdn.jsdelivr.net/gh/lit/dist@3/core/lit-core.min.js';

class A11yHeader extends LitElement {
  static styles = css`
    :host {
      display: block;
      background: var(--color-surface);
      border-bottom: 1px solid var(--color-border);
    }

    /* Not on :host: the page-level * reset would override it */
    header {
      padding: 0 var(--space-4);
    }
  
    .header-inner {
      max-width: 1100px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 64px;
    }
  
    .logo {
      display: flex;
      border-radius: var(--radius-sm);
    }

    /* Offset keeps the real focus ring clear of the frame in the logo */
    .logo:focus-visible {
      outline: 2px solid var(--color-text);
      outline-offset: 4px;
    }
  
    nav a {
      color: var(--color-muted);
      text-decoration: none;
      font-size: var(--text-base);
      padding: var(--space-half) var(--space-2);
      border-radius: var(--radius-sm);
      transition: color 0.15s, background 0.15s;
    }
  
    nav a:hover, nav a:focus-visible {
      color: var(--color-primary);
      background: var(--color-primary-bg);
    }

    nav a:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: 2px;
    }
  `;

  render() {
    return html`
      <header>
        <div class="header-inner">
          <a href="/" class="logo" aria-label="a11y-check home">
            <img src="/logo.svg" alt="" width="136" height="44" />
          </a>
          <nav aria-label="Main navigation">
            <a href="/about.html">About</a>
            <a href="https://github.com/tclaes/a11y-check" target="_blank" rel="noopener">GitHub</a>
          </nav>
        </div>
      </header>
    `;
  }
}

customElements.define('a11y-header', A11yHeader);
