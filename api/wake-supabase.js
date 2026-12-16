const PROJECT_REF = 'cnokksazuhbyobcjhypz';
const SUPABASE_URL = `https://${PROJECT_REF}.supabase.co`;
const SUPABASE_ANON_KEY = 'sb_publishable_l35fK9_W9r9camI0YntIyg_4kK7J9jZ';

async function pingSupabase() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
        const resp = await fetch(`${SUPABASE_URL}/rest/v1/proyectos?select=id&limit=1`, {
            method: 'GET',
            headers: {
                apikey: SUPABASE_ANON_KEY,
                Authorization: `Bearer ${SUPABASE_ANON_KEY}`
            },
            signal: controller.signal
        });
        return { ok: resp.ok, status: resp.status };
    } catch (err) {
        return { ok: false, status: 0, error: err?.message || 'Network error' };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');

    const ping = await pingSupabase();
    if (ping.ok) {
        return res.status(200).json({
            ok: true,
            status: 'active',
            message: 'Supabase está activo y respondiendo.'
        });
    }

    const accessToken = process.env.SUPABASE_ACCESS_TOKEN;
    if (!accessToken) {
        return res.status(200).json({
            ok: false,
            status: 'needs_token',
            httpStatus: ping.status,
            message:
                'Supabase está pausado o iniciando. Para despausarlo automáticamente desde el Modo Admin, agrega la variable de entorno SUPABASE_ACCESS_TOKEN en Vercel.'
        });
    }

    try {
        const infoResp = await fetch(`https://api.supabase.com/v1/projects/${PROJECT_REF}`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            }
        });

        if (!infoResp.ok) {
            return res.status(200).json({
                ok: false,
                status: 'token_error',
                message: `No se pudo consultar el estado en Supabase Management API (HTTP ${infoResp.status}).`
            });
        }

        const project = await infoResp.json();
        const projectStatus = (project?.status || '').toUpperCase();

        if (projectStatus === 'ACTIVE_HEALTHY') {
            return res.status(200).json({
                ok: true,
                status: 'active',
                projectStatus,
                message: 'Supabase está activo.'
            });
        }

        if (
            projectStatus === 'RESTORING' ||
            projectStatus === 'COMING_UP' ||
            projectStatus === 'RESTARTING'
        ) {
            return res.status(200).json({
                ok: false,
                status: 'restoring',
                triggered: false,
                projectStatus,
                message: 'Supabase ya se está reactivando. Espera 1 a 2 minutos.'
            });
        }

        // Si está pausado (INACTIVE / PAUSED), disparar restauración automática
        const restoreResp = await fetch(
            `https://api.supabase.com/v1/projects/${PROJECT_REF}/restore`,
            {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        if (restoreResp.ok) {
            return res.status(200).json({
                ok: false,
                status: 'restoring',
                triggered: true,
                projectStatus,
                message: 'Se activó la reactivación automática de Supabase. Espera 1 a 2 minutos.'
            });
        }

        const errText = await restoreResp.text().catch(() => '');
        return res.status(200).json({
            ok: false,
            status: 'restore_failed',
            projectStatus,
            message: `No se pudo reactivar Supabase automáticamente (HTTP ${restoreResp.status}): ${errText.slice(0, 150)}`
        });
    } catch (err) {
        return res.status(200).json({
            ok: false,
            status: 'error',
            message: err?.message || 'Error contactando Supabase Management API.'
        });
    }
};
