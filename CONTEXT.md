# push-hub

A self-hosted, multi-tenant push-notification service: apps register with it once, then send pushes to their
users' devices through it.

## Language

### Tenants

**Tenant**:
An app registered with push-hub, with its own tenant API key, provider credentials and device tokens.
_Avoid_: client, customer, account

**Slug**:
A tenant's permanent identifier, a DNS-1123 label that the first registration claims.
_Avoid_: tenant id, app id, name

**User id**:
A tenant's own identifier for one of its users. It must be opaque, never an email or a name, because push-hub logs it.
_Avoid_: account id, recipient

**Registration**:
The one-time request that claims a slug with the enroll key and returns the tenant API key.
_Avoid_: enrollment, signup, onboarding (for the request itself)

**Provider**:
One of the two services that deliver a push to a device: APNs (Apple) or FCM (Google).
_Avoid_: platform (that's the device's), Firebase (for the provider; the service account comes from Firebase)

### Keys

**Tenant API key**:
A tenant's `phk_…` bearer key, shown once at registration, that its app's backend sends on every call.
_Avoid_: phk_ key, tenant key, app key, API key (unqualified)

**Enroll key**:
The per-environment secret that authorizes a registration and nothing else.
_Avoid_: admin key, master key, registration key

**Cred key**:
The per-environment AES key that encrypts every tenant's provider credentials at rest.
_Avoid_: encryption key, master key

**Provider credentials**:
A tenant's APNs signing key (its `.p8`) and/or Firebase service-account key, which push-hub sends with.
_Avoid_: certificates, push keys, creds (in prose)

**Credentials update**:
A request, made with the tenant API key, that changes a tenant's provider credentials. A provider it names is replaced or
dropped; one it leaves out is kept.
_Avoid_: re-registration, full replacement

**Key rotation**:
Giving a tenant a new tenant API key in place of its old one. Its provider credentials don't change.
_Avoid_: credentials update (that's the provider credentials), key reset

**Private value**:
A value push-hub never writes to a log, an error answer or an error report: a device token, provider credentials
(encrypted or not), or one of push-hub's keys or its hash. A user id isn't one, but still stays out of error reports.
_Avoid_: secret (a device token isn't one), sensitive data

### Environments

**Environment**:
One of push-hub's two deployments, dev or prod, each with its own database, enroll key and cred key.
_Avoid_: server (alone)

**Deployed**:
Running on the server as one of the two environments, dev included.
_Avoid_: production, in production (a deployed dev push-hub isn't prod)

**Dev machine**:
A developer's own computer, where push-hub runs from a checkout. Never the dev environment.
_Avoid_: development, dev (alone), local environment

**APNs server**:
Which of Apple's two push servers, production or sandbox, a tenant's APNs credentials send to. The iOS app's build
decides it (TestFlight and App Store builds: production; Xcode debug builds: sandbox), never push-hub's environment.
_Avoid_: APNs environment, development (for the sandbox), dev/prod (for Apple's servers)
