# Node major: keep it equal to .nvmrc, which deploy.yml's test job reads.
FROM node:22-alpine

WORKDIR /app

# pnpm-workspace.yaml must be copied alongside the manifests, before install: its
# `allowBuilds` allowlist for `esbuild` is what lets pnpm run esbuild's native
# postinstall build. Without it here, the install fails with ERR_PNPM_IGNORED_BUILDS.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Not root's home: `node` must be able to read it, or each migration re-downloads pnpm.
ENV COREPACK_HOME=/corepack

# pnpm's version comes from package.json's packageManager, so the image and CI can't drift.
RUN corepack enable && corepack install
RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm build

# GIT_COMMIT is set AFTER build so a changing SHA never busts the install/build cache layers.
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=$GIT_COMMIT

EXPOSE 3000 9464

# After pnpm install, which would otherwise skip the devDependencies that the migration needs.
ENV NODE_ENV=production
# So the app can't change the code it runs: files stay root's, `node` can't write to HOME (Node loads modules from
# $HOME/.node_modules), and tsx keeps no compiled copies in /tmp.
ENV HOME=/nonexistent TSX_DISABLE_CACHE=1
USER node

# Single-stage on purpose: the deploy migrate step runs `pnpm db:migrate`
# (tsx src/migrate.ts) against this same image, so devDependencies and src/
# must stay in the final image — do not slim this to a prod-deps-only stage.

# Not 127.0.0.1: ask where Traefik does (tayl0r/vps DEPLOY.md § Health check).
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --start-interval=1s --retries=3 \
  CMD node -e "fetch('http://'+os.hostname()+':3000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/index.js"]
