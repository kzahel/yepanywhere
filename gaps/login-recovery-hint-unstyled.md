# The direct login page's password-recovery hint has no style

`packages/client/src/pages/LoginPage.tsx:167` renders the "Forgot your
password?" hint as a bare `<p>`. Its setup-mode sibling two lines above uses
`styles.hint` from `LoginLayout.module.css`. The recovery hint therefore
renders in the inherited body size and color, larger and darker than every
other line on the page (captured at 1000×600 and 375×812 during F54 of the
harsh-review fixes).

Cheap fix: give it `className={styles.hint}` too. It was first left alone
because the login styles still lived in the frozen global `index.css`; they
have since moved to `LoginLayout.module.css`, so nothing blocks it now.

Found 2026-09-26 while fixing the harsh-review item that hides the limited-user
Username field.
