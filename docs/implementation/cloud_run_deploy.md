# Despliegue en Google Cloud Run

Guía para desplegar `business-blueprints` en Cloud Run. La app es Node puro
(sin dependencias, sin build step) + SQLite, así que el despliegue es un
contenedor mínimo.

## Requisitos previos

1. Un proyecto en GCP con facturación activa.
2. `gcloud` CLI instalado y autenticado:
   ```bash
   gcloud auth login
   gcloud config set project TU_PROYECTO_ID
   ```
3. Habilitar las APIs necesarias (una sola vez):
   ```bash
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
   ```

## Despliegue manual (un comando)

Desde la raíz del repo:

```bash
gcloud run deploy business-blueprints \
  --source . \
  --region europe-west1 \
  --allow-unauthenticated \
  --port 8080
```

`--source .` usa Cloud Build: construye la imagen con el `Dockerfile` del
repo y la sube a Artifact Registry automáticamente. Al terminar imprime la
URL del servicio (`https://business-blueprints-xxxx-xx.a.run.app`).

## Qué hace el contenedor

- **Imagen**: `node:20-slim`, usuario no-root, solo copia `server/` y `ui/`.
- **Arranque**: `node server/seed.js && node server/index.js`.
  - El seed es idempotente: si el demo ya existe, no hace nada.
  - El servidor escucha en `0.0.0.0:$PORT` (Cloud Run inyecta `PORT=8080`).
- **Base de datos**: SQLite en `/app/server/blueprints.db` — **efímera**.
  Los datos del demo se re-siembran en cada arranque del contenedor. Si un
  usuario edita blueprints, esos cambios se pierden al reiniciar/desplegar.
  Para persistencia real: montar un volumen o migrar a Cloud SQL.

## Despliegue automático con GitHub Actions (opcional)

Crea `.github/workflows/deploy.yml`:

```yaml
name: Deploy to Cloud Run

on:
  push:
    branches: [main]

env:
  PROJECT_ID: tu-proyecto-gcp
  REGION: europe-west1
  SERVICE: business-blueprints

jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write  # Workload Identity Federation (sin claves)

    steps:
      - uses: actions/checkout@v4

      - id: auth
        uses: google-github-actions/auth@v2
        with:
          workload_identity_provider: projects/NUMERO/locations/global/workloadIdentityPools/POOL/providers/PROVIDER
          service_account: deployer@tu-proyecto.iam.gserviceaccount.com

      - id: deploy
        uses: google-github-actions/deploy-cloudrun@v2
        with:
          service: ${{ env.SERVICE }}
          region: ${{ env.SERVICE_REGION || env.REGION }}
          source: .
```

> La federación de identidades requiere configuración previa en GCP
> (`gcloud iam workload-identity-pools create ...`). Alternativa más simple
> para empezar: crear una clave JSON de la service account y guardarla como
> secreto `GCP_SA_KEY` en GitHub, usando `credentials_json` en el step auth.

## Verificación post-despliegue

```bash
# La UI carga
curl -s -o /dev/null -w "%{http_code}" https://TU-URL/          # 200

# La API responde con el demo sembrado
curl -s https://TU-URL/api/blueprints
```

En la app: el indicador de conexión debe pasar de "connecting…" a "online"
y el blueprint demo debe aparecer cargado.

## Coste

Con tráfico bajo, Cloud Run queda dentro del free tier (2 millones de
requests/mes). SSE mantiene instancias vivas mientras haya conexiones; con
pocos usuarios concurrentes el coste es despreciable.
