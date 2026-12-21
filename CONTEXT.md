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

**Registration**:
The one-time request that claims a slug with the enroll key and returns the tenant API key.
_Avoid_: enrollment, signup, onboarding (for the request itself)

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
