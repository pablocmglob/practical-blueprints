# Despliegue en Fly.io

Guía para desplegar `business-blueprints` en Fly.io con **persistencia
real**: la base SQLite vive en un volumen, así que los blueprints que cree
el equipo sobreviven a redeploys y reinicios. La app queda siempre activa
(una máquina mínima encendida, sin cold starts).

## Por qué Fly.io y no Vercel

La app es un servidor Node de larga vida (`node:http`) con SSE (conexiones
persistentes) y SQLite (fichero en disco). Vercel solo ejecuta funciones
serverless sin sistema de archivos persistente, así que no puede servir
esta arquitectura. Fly.io ejecuta el contenedor Docker tal cual, con
volumen persistente.

## Requisitos previos

1. Instalar la CLI de Fly (`flyctl`):
   - Windows (PowerShell): `pwsh -c "iwr https://fly.io/install.ps1 -useb | iex"`
   - macOS/Linux: `curl -L https://fly.io/install.sh | sh`
2. Crear cuenta y autenticar:
   ```bash
   fly auth signup   # o: fly auth login
   ```

## Despliegue (primera vez)

Desde la raíz del repo:

```bash
# 1. Crear la app (no despliega todavía)
fly launch --no-deploy --copy-config --name business-blueprints --region mad

# 2. Crear el volumen persistente (UNA sola vez)
fly volumes create blueprints_data --size 1 --region mad

# 3. Desplegar
fly deploy
```

Al terminar, `fly deploy` imprime la URL pública:
`https://business-blueprints.fly.dev` — esa es la URL para el equipo.

> **Nota sobre la región**: `mad` = Madrid. Cámbiala si el equipo está en
> otra zona (`fly platform regions`). La región del volumen y de la app
> deben coincidir.

## Qué hace el despliegue

- **Imagen**: `node:22-slim` (Node ≥ 22.5 es obligatorio: `db.js` usa
  `node:sqlite`, que no existe en Node 20), usuario no-root, solo copia
  `server/` y `ui/`.
- **Arranque**: `node server/seed.js && node server/index.js`. El seed es
  idempotente: si el demo ya existe, no hace nada.
- **Puerto**: el servidor escucha en `0.0.0.0:$PORT` (Fly inyecta
  `PORT=8080`, configurado en `fly.toml`).
- **Base de datos**: SQLite en `/data/blueprints.db`, sobre el volumen
  `blueprints_data` — **persistente**. Los datos del demo se siembran en
  el primer arranque; las ediciones del equipo se conservan.

## Siempre activa (para uso en equipo)

`fly.toml` ya viene configurado para siempre-activa:

- `auto_stop_machines = "off"` — la máquina nunca se duerme por inactividad.
- `min_machines_running = 1` — siempre hay al menos una encendida.

Coste aproximado: una `shared-cpu-1x` con 512 MB + volumen de 1 GB ronda
los **5–10 USD/mes**. Si el uso es muy ligero y prefieres pagar casi nada,
cambia `auto_stop_machines` a `"stop"` y `min_machines_running` a `0` —
habrá unos segundos de espera tras ~15 min de inactividad.

## Despliegues siguientes

Con el workflow de GitHub Actions (`.github/workflows/deploy.yml`), cada
push a `main` ejecuta la suite completa de tests y, si pasan, despliega
automáticamente en Fly. Solo requiere un paso de configuración:

1. Crear el token con scope `deploy`:
   ```bash
   fly tokens create deploy -a business-blueprints
   ```
2. En GitHub: **Settings → Secrets and variables → Actions → New secret**,
   nombre `FLY_API_TOKEN`, valor = el token del paso 1.

Sin GitHub Actions, el despliegue manual sigue siendo:

```bash
fly deploy
```

## Comandos útiles

```bash
fly status          # estado de la app y las máquinas
fly logs            # logs en vivo
fly ssh console     # consola dentro del contenedor
fly scale count 1   # asegurar una sola máquina (SQLite no admite varias)
fly certs add tudominio.com   # dominio propio con TLS automático
```

> **Importante**: mantener **una sola máquina**. SQLite es un archivo
> local; con varias máquinas cada una tendría su propia base de datos
> desincronizada. `fly scale count 1` lo garantiza.

## Datos y copias de seguridad

Los datos viven en el volumen `blueprints_data`. Para respaldar:

```bash
fly s3 token create            # si usas backups automáticos de Fly
# o copia puntual del fichero:
fly ssh sftp get /data/blueprints.db ./backup-blueprints.db
```
