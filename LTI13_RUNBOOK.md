# LTI 1.3 / Advantage: status and setup steps

> **Do not enable LTI 1.3 in production yet.** Keep `LTI13_ENABLED` unset, as
> [DEPLOY.md](DEPLOY.md) says. The 1.3 launch records the Canvas course id the
> launch claims without asking Canvas, and binds an assignment by the claimed
> Canvas assignment id alone. It lacks the course checks the LTI 1.1 launch
> has, so a launch could give staff access to the wrong course's assignment.
> The steps below are for a test Canvas instance until that is fixed.

## Why 1.1 today, and what 1.3 would add

DraftTrace launches through **LTI 1.1** (OAuth 1.0a with a shared secret).
1.1 can be installed by an instructor in a course, with no account admin.
1.3 needs an **account-level Developer Key**, which only a Canvas admin can
create.

| | LTI 1.1 (today) | LTI 1.3 / Advantage |
|---|---|---|
| Trust | shared secret + HMAC (a secret both sides hold) | **RS256**: Canvas signs, the tool verifies against Canvas's public JWKS. Nothing secret is shared. |
| Roster ("not started" counts) | Canvas REST token (`courseStudentCount`) | **NRPS**, the Names and Role service (not built) |
| Grade write-back | none | **AGS**, scores posted to the Canvas gradebook (not built) |
| Assignment creation | manual, or created on a link's first launch | **Deep Linking 2.0** (not built) |
| Direction of travel | legacy; Canvas is moving tools to 1.3 | the supported standard |

## What is built, and what it lacks

- `server/lib/lti13.ts`: tool key pair and JWKS, and **id_token verification**
  (RS256, audience, expiry, deployment, nonce replay). Unit tests in
  `test/lti13.test.ts` cover a valid token, instructor roles, and rejection of
  a replayed nonce, a wrong deployment, a wrong audience, an expired token, a
  token signed by another key and a different message version.
- `server/routes/lti13.ts`: OIDC login (`/api/lti13/login`), `/api/lti13/launch`
  and `/api/lti13/jwks.json`. A launch creates or updates the user, records
  their role in the launch's course (from the context roles only; institution
  and system roles never count), and sends a student to the assignment whose
  Canvas assignment id matches the launch. Embedding follows
  `LTI_FRAME_ANCESTORS` / `CANVAS_BASE_URL` (see DEPLOY.md).
- `lti13_deployments` table (migration `0012`): one row per registered platform.
- **Mounted only when `LTI13_ENABLED=1`**, so the 1.1 path is untouched while
  it is off.

Compared with the 1.1 launch, the 1.3 launch does **not** have:

- a Canvas REST check of the course: the claimed `canvas_course_id` is
  recorded as is;
- a context or course check when binding an assignment: it matches by
  `canvas_assignment_id` alone;
- resource-link rows: a launch with no matching synced assignment goes to
  the student home, not to an assignment of its own;
- the same staff routing: a staff launch from a writing assignment opens
  `/instructor`, not that assignment's submissions;
- NRPS roster sync, AGS grade write-back and Deep Linking.

## Setup on a test instance

Creating a Developer Key is an account-level change in Canvas. Whoever holds
the Canvas admin role should create it by hand with these steps, so the key
stays under their control.

1. **Generate the tool key pair** (once). The server needs a PKCS#8 private
   key, which begins `-----BEGIN PRIVATE KEY-----`. `openssl genrsa` on
   macOS's built-in LibreSSL writes `-----BEGIN RSA PRIVATE KEY-----`
   (PKCS#1), which the server rejects; `genpkey` writes PKCS#8 on both
   LibreSSL and OpenSSL 3:
   ```bash
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out lti13_private.pem
   openssl rsa -in lti13_private.pem -pubout -out lti13_public.pem
   head -1 lti13_private.pem   # must print -----BEGIN PRIVATE KEY-----
   ```
   An existing PKCS#1 key can be converted with
   `openssl pkcs8 -topk8 -nocrypt -in old.pem -out lti13_private.pem`.
   Put them in the environment (newlines as `\n`, or a secrets manager):
   ```
   LTI13_ENABLED=1
   LTI13_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----"
   LTI13_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----"
   ```
   `LTI_APP_BASE` must be the public base URL: the launch redirect URI is
   `<LTI_APP_BASE>/api/lti13/launch`. Restart the server and confirm that
   `GET <APP_BASE>/api/lti13/jwks.json` returns one key.

2. **Create the LTI Developer Key** in Canvas: **Admin → Developer Keys → + Developer Key → + LTI Key**. Choose **Enter URL** or **Paste JSON**. Key fields:
   - Target Link URI: `<APP_BASE>/api/lti13/launch`
   - OpenID Connect Initiation URL: `<APP_BASE>/api/lti13/login`
   - JWK Method: **Public JWK URL** → `<APP_BASE>/api/lti13/jwks.json`
   - Redirect URIs: `<APP_BASE>/api/lti13/launch`
   - Custom fields:
     ```
     canvas_course_id=$Canvas.course.id
     canvas_assignment_id=$Canvas.assignment.id
     ```
   - Placements: **Course Navigation** and **Assignment Selection**.
   - Scopes: NRPS (`…/lti-nrps/…/contextmembership.readonly`) and AGS
     (`…/lineitem`, `…/score`, `…/result.readonly`) can be enabled now for
     later use. Nothing in the tool calls them yet.

3. **Turn the key on** and copy the generated **Client ID**. Then **Admin → Settings → Apps → + App → By Client ID**, paste it and install. This gives the **Deployment ID**.

4. **Register the deployment** in DraftTrace with one row in `lti13_deployments`
   (there is no admin page or helper for this):
   ```sql
   insert into lti13_deployments (issuer, client_id, deployment_id, auth_login_url, auth_token_url, jwks_url)
   values (
     'https://canvas.instructure.com',                          -- the launch's `iss`; check it
     '<Client ID from step 3>',
     '<Deployment ID from step 3>',
     'https://<school>.instructure.com/api/lti/authorize_redirect',
     'https://<school>.instructure.com/login/oauth2/token',
     'https://<school>.instructure.com/api/lti/security/jwks'
   );
   ```
   The three platform URLs come from Canvas's LTI configuration for your
   instance.

5. **Test** in a sandbox course: launch from the course navigation. It should
   reach `/api/lti13/login`, go to Canvas, post back to `/api/lti13/launch`
   and land in DraftTrace.

## Remaining work before 1.3 can be switched on

- The same Canvas REST course check and context-scoped assignment binding as
  the 1.1 launch (DEPLOY.md, "What a launch is trusted for").
- Resource-link rows, as in `server/routes/lti.ts`, and a test against a live
  Canvas of every launch path, coding assignments included.
- `server/lib/nrps.ts`: fetch the official roster, replacing `courseStudentCount`.
- `server/lib/ags.ts`: client-credentials token grant and score post-back on submission.
- Deep Linking 2.0 response (assignment creation).
- Run 1.1 and 1.3 side by side during the transition, then retire 1.1.
