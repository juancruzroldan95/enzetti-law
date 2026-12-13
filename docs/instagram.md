# Instagram y renovación automática

El cron de Vercel llama a `/api/refresh-instagram-token` cada lunes a las 13:00 UTC
(10:00 en Argentina). La ruta exige `Authorization: Bearer <CRON_SECRET>`.

## Instagram Login

Para la renovación periódica, usar un token de larga duración obtenido con
**Instagram API con Instagram Login** en la app de Meta. El token obtenido con
Facebook Login en Graph API Explorer pertenece a otro flujo.

1. En la app de Meta, configurar Instagram API con Instagram Login y autorizar la
   cuenta profesional del estudio con el permiso `instagram_business_basic`.
2. Generar un token de larga duración desde esa configuración. Si se obtiene un
   token corto mediante OAuth, intercambiarlo por uno largo antes de activarlo.
3. Validar el perfil y las publicaciones con `graph.instagram.com` antes de
   cambiar las variables de producción.
4. Configurar `INSTAGRAM_AUTH_MODE=instagram` e `INSTAGRAM_ACCESS_TOKEN` con ese
   token en Vercel. El servicio consulta `/me`, para no reutilizar por error el ID
   del flujo de Facebook Login.
5. Desplegar nuevamente para aplicar las variables.

Los tokens de larga duración de Instagram deben tener al menos 24 horas y seguir
vigentes para renovarse. La ejecución semanal deja margen antes de su vencimiento.
Un token vencido o revocado requiere volver a autorizar la cuenta.

El servicio renueva con `GET https://graph.instagram.com/refresh_access_token`,
`grant_type=ig_refresh_token`. Verifica que la respuesta tenga una duración larga
y que el token pueda leer el perfil y las publicaciones antes de guardarlo en Vercel.
El cron actualiza la variable, solicita un despliegue de **producción** y devuelve
`expiresAt`, `expiresIn` y `deploymentId` cuando Vercel confirma `READY`.

## Variables del cron

- `CRON_SECRET`: autorización de Vercel Cron.
- `VERCEL_TOKEN`: credencial con acceso al proyecto y permiso para actualizar sus
  variables y crear despliegues.
- `VERCEL_PROJECT_ID`: proyecto del sitio.
- `VERCEL_INSTAGRAM_ENV_ID`: ID de la variable `INSTAGRAM_ACCESS_TOKEN` destinada a
  producción; no es el ID de la cuenta de Instagram.
- `INSTAGRAM_ACCESS_TOKEN`: token largo de Instagram Login.
- `INSTAGRAM_AUTH_MODE`: `instagram` para activar este flujo.
- `INSTAGRAM_GRAPH_API_VERSION`: opcional, `v22.0` por defecto.

## Compatibilidad con Facebook Login

Si `INSTAGRAM_AUTH_MODE` no está definido, el feed conserva Facebook Login. Este
modo necesita además `INSTAGRAM_USER_ID`, `META_APP_ID` y `META_APP_SECRET`.

El canje documentado por Meta convierte un token corto de usuario en uno de unos
60 días. Para recuperar el feed si el token venció, volver a autorizar al usuario
de Facebook que administra la página vinculada a la cuenta profesional, emitir
un token corto desde la misma app, canjearlo por uno largo y validar el perfil y
las publicaciones de la cuenta antes de guardarlo. El cron inspecciona el tipo,
la app y la validez del token antes del canje y comprueba el nuevo vencimiento.
Si Meta conserva el vencimiento, el cron se detiene en `refresh_token`.

## Verificación

### Logs del cron en Sentry

El servidor envía logs estructurados con el SDK de Sentry. En Explore → Logs,
seleccionar `enzetti-law`, `production` y hasta 30 días, filtrar por
`service:instagram-cron` y seguir cada `run_id` en orden de tiempo. Las etapas son
`authorization`, `configuration`, `refresh_token`, `update_environment` y `redeploy`.
Las llamadas incluyen `operation`. Los rechazos de Meta registran códigos numéricos
y las respuestas de Vercel, `http_status`.

`vercel.deployment.requested` guarda el ID que devolvió el POST. Con ese ID,
`vercel.deployment.ready` confirma el build y `vercel.deployment.failed` registra
un estado terminal fallido. Si el estado sigue sin confirmar, el cron registra
`vercel.deployment.pending` y marca el check-in con error. Consultar el ID en Vercel
antes de volver a solicitar un deploy. Si el PATCH ya quedó aplicado, la variable
tiene el valor nuevo y el sitio seguirá usando el despliegue anterior hasta que
se complete uno nuevo.

Ejecutar `node --test tests/instagram-cron.test.mjs`, `npm run astro -- check` y
`npm run build`. Tras el despliegue autorizado, verificar la tarjeta de la home.
Esperar al cron programado y cruzar su check-in en Crons con los logs del mismo
horario. Si el token inicial de Instagram Login tiene menos de 24 horas a esa
hora, Meta todavía puede rechazar su renovación. La ruta de producción escribe
en Vercel y solicita un despliegue.

Referencias de Meta:

- [Instagram API con Instagram Login](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/get-started/)
- [Renovar el token](https://developers.facebook.com/docs/instagram-platform/reference/refresh_access_token/)
