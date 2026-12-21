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
# Files stay root's, so the app can't change the code it runs. Node also loads modules from $HOME/.node_modules, and
# tsx runs compiled copies it keeps in /tmp, so HOME can't be a folder `node` can write to, and tsx keeps no cache.
ENV HOME=/nonexistent TSX_DISABLE_CACHE=1
USER node

# Single-stage on purpose: the deploy migrate step runs `pnpm db:migrate`
# (tsx src/migrate.ts) against this same image, so devDependencies and src/
# must stay in the final image — do not slim this to a prod-deps-only stage.
CMD ["node", "dist/index.js"]
