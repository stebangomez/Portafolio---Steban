class StorageService {
    constructor() {
        this.dbConfig = AppConfig.CV_DB;
        this.supabaseConfig = AppConfig.SUPABASE;
        this.supabase = null;
        this.cloudReachable = null;
        this.lastCloudError = null;
        this.lastUploadError = null;
        this._pendingCloudSyncs = new Set();
        this._projectSyncQueue = Promise.resolve();
        this._syncListeners = new Set();
        this.initSupabaseClient();
    }

    initSupabaseClient() {
        try {
            if (window.supabase && this.supabaseConfig?.URL && this.supabaseConfig?.ANON_KEY) {
                this.supabase = window.supabase.createClient(
                    this.supabaseConfig.URL,
                    this.supabaseConfig.ANON_KEY,
                    {
                        auth: {
                            persistSession: true,
                            autoRefreshToken: true,
                            detectSessionInUrl: true
                        }
                    }
                );
            }
        } catch (error) {
            console.warn('No se pudo inicializar el cliente de Supabase:', error);
        }
    }

    onSyncStatusChange(callback) {
        if (typeof callback === 'function') {
            this._syncListeners.add(callback);
        }
    }

    notifySyncStatus(status) {
        this._syncListeners.forEach((cb) => {
            try {
                cb(status);
            } catch {}
        });
    }

    isNetworkErrorMessage(message) {
        const msg = String(message || '').toLowerCase();
        return (
            msg.includes('failed to fetch') ||
            msg.includes('networkerror') ||
            msg.includes('network request failed') ||
            msg.includes('load failed') ||
            msg.includes('err_name_not_resolved') ||
            msg.includes('fetch') ||
            msg.includes('timeout') ||
            msg.includes('unexpected token') ||
            msg.includes('not valid json') ||
            msg.includes('521') ||
            msg.includes('502') ||
            msg.includes('503') ||
            msg.includes('504') ||
            msg.includes('530')
        );
    }

    async wakeCloudProject() {
        try {
            const resp = await fetch('/api/wake-supabase', {
                method: 'POST',
                headers: { Accept: 'application/json' }
            });
            if (!resp.ok) {
                return { ok: false, status: 'unavailable' };
            }
            return await resp.json();
        } catch {
            return { ok: false, status: 'unavailable' };
        }
    }

    formatCloudError(error) {
        const raw = typeof error === 'string' ? error : error?.message || 'Error desconocido de sincronización';
        const lower = raw.toLowerCase();

        if (this.isNetworkErrorMessage(raw)) {
            return 'No hay conexión con el servidor de Supabase (es posible que el proyecto esté pausado o sin internet).';
        }
        if (
            lower.includes('row-level security') ||
            lower.includes('permission denied') ||
            lower.includes('jwt') ||
            lower.includes('unauthorized') ||
            lower.includes('not authenticated') ||
            lower.includes('401') ||
            lower.includes('403')
        ) {
            return 'Tu sesión en la nube no está autenticada o expiró. Cierra sesión e ingresa con tu contraseña oficial de Supabase.';
        }
        return raw;
    }

    trackCloudPromise(promise) {
        this._pendingCloudSyncs.add(promise);
        promise.finally(() => {
            this._pendingCloudSyncs.delete(promise);
        });
        return promise;
    }

    async flushCloudSyncs() {
        if (this._pendingCloudSyncs.size === 0) return;
        await Promise.allSettled(Array.from(this._pendingCloudSyncs));
    }

    onPasswordRecovery(callback) {
        if (!this.supabase || typeof callback !== 'function') return;
        this.supabase.auth.onAuthStateChange((event, session) => {
            if (event === 'PASSWORD_RECOVERY') {
                callback(session);
            }
        });
    }

    async signInAdmin(email, password) {
        if (!this.supabase) {
            return { ok: false, isNetworkError: true, error: 'Cliente Supabase no disponible' };
        }
        try {
            const { data, error } = await this.supabase.auth.signInWithPassword({
                email: email.trim(),
                password
            });
            if (error) {
                const isNet = this.isNetworkErrorMessage(error.message);
                if (isNet) {
                    this.cloudReachable = false;
                    this.lastCloudError = this.formatCloudError(error);
                } else {
                    this.cloudReachable = true;
                }
                return { ok: false, isNetworkError: isNet, error: error.message };
            }
            this.cloudReachable = true;
            this.lastCloudError = null;
            this.notifySyncStatus({ ok: true, authenticated: true });
            return { ok: true, isNetworkError: false, user: data.user, session: data.session };
        } catch (err) {
            const isNet = this.isNetworkErrorMessage(err?.message);
            this.cloudReachable = false;
            this.lastCloudError = this.formatCloudError(err);
            return {
                ok: false,
                isNetworkError: isNet,
                error: err?.message || 'Error de red al autenticar'
            };
        }
    }

    async sendPasswordRecoveryEmail(email) {
        if (!this.supabase) {
            return { ok: false, error: 'Cliente Supabase no disponible' };
        }
        try {
            const redirectTo = `${window.location.origin}${window.location.pathname}`;
            const { error } = await this.supabase.auth.resetPasswordForEmail(email.trim(), {
                redirectTo
            });
            if (error) {
                return { ok: false, error: this.formatCloudError(error) };
            }
            return { ok: true };
        } catch (err) {
            return { ok: false, error: this.formatCloudError(err) };
        }
    }

    getEffectiveAdminPassword() {
        const customPass = this.getJSON(AppConfig.STORAGE_KEYS.ADMIN_PASSWORD, null);
        if (customPass && typeof customPass === 'string' && customPass.trim().length > 0) {
            return customPass.trim();
        }
        return AppConfig.DEFAULT_PASSWORD;
    }

    async updateAdminPassword(newPassword) {
        const cleanPassword = (newPassword || '').trim();
        if (cleanPassword.length < 6) {
            return { ok: false, error: 'La nueva contraseña debe tener al menos 6 caracteres.' };
        }

        if (!this.supabase) {
            return { ok: false, error: 'Cliente Supabase no disponible.' };
        }

        const hasSession = await this.hasActiveSupabaseSession();
        if (!hasSession) {
            return {
                ok: false,
                error: 'No hay una sesión activa en Supabase Auth. Inicia sesión con tu contraseña oficial o usa "¿Olvidaste tu contraseña?".'
            };
        }

        try {
            const { error: authErr } = await this.supabase.auth.updateUser({ password: cleanPassword });
            if (authErr) {
                return { ok: false, error: this.formatCloudError(authErr) };
            }
        } catch (err) {
            return { ok: false, error: this.formatCloudError(err) };
        }

        const saveResult = await this.setJSONAsync(AppConfig.STORAGE_KEYS.ADMIN_PASSWORD, cleanPassword, {
            syncCloud: true
        });
        if (!saveResult.cloudOk) {
            return {
                ok: false,
                error: saveResult.error || 'Se actualizó Auth pero no se pudo guardar en textos_sitio.'
            };
        }

        return { ok: true };
    }

    async signOutAdmin() {
        if (!this.supabase) return;
        try {
            await this.flushCloudSyncs();
            await this.supabase.auth.signOut();
            this.notifySyncStatus({ ok: true, authenticated: false });
        } catch (error) {
            console.warn('Error cerrando sesión en Supabase:', error);
        }
    }

    async hasActiveSupabaseSession() {
        if (!this.supabase) return false;
        try {
            const { data } = await this.supabase.auth.getSession();
            return Boolean(data?.session);
        } catch {
            return false;
        }
    }

    getJSON(key, fallback = null) {
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : fallback;
        } catch (error) {
            console.warn(`Error leyendo clave "${key}" de localStorage:`, error);
            return fallback;
        }
    }

    setJSON(key, value, options = { syncCloud: true }) {
        let localOk = false;
        try {
            localStorage.setItem(key, JSON.stringify(value));
            localOk = true;
        } catch (error) {
            console.error(`Error guardando clave "${key}" en localStorage:`, error);
        }

        if (options?.syncCloud !== false && this.supabase) {
            this.trackCloudPromise(this.syncKeyToCloud(key, value));
        }

        return localOk;
    }

    async setJSONAsync(key, value, options = { syncCloud: true }) {
        let localOk = false;
        let localError = null;
        try {
            localStorage.setItem(key, JSON.stringify(value));
            localOk = true;
        } catch (error) {
            localError =
                error?.name === 'QuotaExceededError'
                    ? 'El almacenamiento local del navegador está lleno.'
                    : error?.message || 'Error guardando en navegador.';
            console.error(`Error guardando clave "${key}" en localStorage:`, error);
        }

        if (options?.syncCloud === false || !this.supabase) {
            return {
                ok: localOk,
                localOk,
                cloudOk: options?.syncCloud === false,
                error: localError
            };
        }

        const cloudRes = await this.trackCloudPromise(this.syncKeyToCloud(key, value));
        return {
            ok: cloudRes.ok,
            localOk,
            cloudOk: cloudRes.ok,
            error: cloudRes.ok ? localError : cloudRes.error
        };
    }

    getSession(key) {
        try {
            return sessionStorage.getItem(key);
        } catch (error) {
            return null;
        }
    }

    setSession(key, value) {
        try {
            sessionStorage.setItem(key, value);
        } catch (error) {
            console.warn('No se pudo guardar en sessionStorage:', error);
        }
    }

    async syncFromCloud() {
        if (!this.supabase) return false;
        let updatedAny = false;
        let networkFailure = null;

        try {
            // 1. Sincronizar proyectos desde tabla 'proyectos'
            const { data: rowsProyectos, error: errProj } = await this.supabase
                .from(this.supabaseConfig.TABLES.PROJECTS)
                .select('*')
                .eq('activo', true)
                .order('orden', { ascending: true })
                .order('created_at', { ascending: true });

            if (errProj) {
                if (this.isNetworkErrorMessage(errProj.message)) {
                    networkFailure = errProj;
                }
                console.warn('Error leyendo proyectos desde Supabase:', errProj.message);
            } else if (Array.isArray(rowsProyectos) && rowsProyectos.length > 0) {
                const mappedProjects = rowsProyectos.map((row) => {
                    const rawLink = row.enlace_proyecto || '';
                    const isGalleryLink = rawLink.startsWith('2d-gallery:');
                    let galleryImages = [];
                    if (isGalleryLink) {
                        try {
                            const parsed = JSON.parse(rawLink.slice('2d-gallery:'.length));
                            if (Array.isArray(parsed)) {
                                galleryImages = parsed.filter(Boolean);
                            }
                        } catch {}
                    }
                    const is2D = isGalleryLink || (!row.modelo_3d_url && !rawLink) || row.categoria === '2d';
                    if (is2D && galleryImages.length === 0 && row.imagen_url) {
                        galleryImages = [row.imagen_url];
                    }

                    return {
                        id: row.id,
                        name: row.titulo,
                        category: row.categoria || 'otros',
                        type: is2D ? '2d' : '3d',
                        image: row.imagen_url || galleryImages[0] || '',
                        images: galleryImages,
                        model: is2D ? '' : (row.modelo_3d_url || ''),
                        embedType: !is2D && rawLink ? 'sketchfab' : '',
                        embedUrl: !is2D ? rawLink : '',
                        description: row.descripcion || ''
                    };
                });
                this.setJSON(AppConfig.STORAGE_KEYS.PROJECTS, mappedProjects, { syncCloud: false });
                updatedAny = true;
            }

            // 2. Sincronizar textos editables y configuraciones (categorías, software, contraseña) desde 'textos_sitio'
            const { data: rowsTextos, error: errText } = await this.supabase
                .from(this.supabaseConfig.TABLES.TEXTS)
                .select('clave, contenido');

            if (errText) {
                if (this.isNetworkErrorMessage(errText.message)) {
                    networkFailure = networkFailure || errText;
                }
                console.warn('Error leyendo textos desde Supabase:', errText.message);
            } else if (Array.isArray(rowsTextos)) {
                const syncedTexts = {};
                let hasPageKeys = false;

                rowsTextos.forEach((row) => {
                    if (!row.clave) return;

                    if (row.clave === 'config.categories') {
                        try {
                            const parsedCats = JSON.parse(row.contenido);
                            if (Array.isArray(parsedCats) && parsedCats.length > 0) {
                                this.setJSON(AppConfig.STORAGE_KEYS.CATEGORIES, parsedCats, { syncCloud: false });
                                updatedAny = true;
                            }
                        } catch {}
                    } else if (row.clave === 'config.software_stack') {
                        try {
                            const parsedSoft = JSON.parse(row.contenido);
                            if (Array.isArray(parsedSoft) && parsedSoft.length > 0) {
                                this.setJSON(AppConfig.STORAGE_KEYS.SOFTWARE, parsedSoft, { syncCloud: false });
                                updatedAny = true;
                            }
                        } catch {}
                    } else if (row.clave === 'config.admin_password') {
                        if (row.contenido && row.contenido.trim().length > 0) {
                            this.setJSON(AppConfig.STORAGE_KEYS.ADMIN_PASSWORD, row.contenido.trim(), { syncCloud: false });
                        }
                    } else if (row.clave.startsWith('index.') || row.clave.startsWith('about.')) {
                        syncedTexts[row.clave] = row.contenido;
                        hasPageKeys = true;
                    }
                });

                this.setJSON(AppConfig.STORAGE_KEYS.TEXTS, syncedTexts, { syncCloud: false });
                if (hasPageKeys) {
                    updatedAny = true;
                }
            }

            // 3. Sincronizar enlaces y CV desde tabla 'enlaces_sitio'
            const { data: rowsEnlaces, error: errLinks } = await this.supabase
                .from(this.supabaseConfig.TABLES.LINKS)
                .select('clave, titulo, url');

            if (errLinks) {
                if (this.isNetworkErrorMessage(errLinks.message)) {
                    networkFailure = networkFailure || errLinks;
                }
                console.warn('Error leyendo enlaces desde Supabase:', errLinks.message);
            } else if (Array.isArray(rowsEnlaces) && rowsEnlaces.length > 0) {
                const linksObj = this.getJSON(AppConfig.STORAGE_KEYS.LINKS, { ...AppConfig.DEFAULT_LINKS });
                let linksChanged = false;

                rowsEnlaces.forEach((row) => {
                    if (row.clave === 'contactBtn' || row.clave === 'emailLink' || row.clave === 'instagramLink') {
                        linksObj[row.clave] = {
                            text: row.titulo || AppConfig.DEFAULT_LINKS[row.clave]?.text || '',
                            href: row.url || AppConfig.DEFAULT_LINKS[row.clave]?.href || '#'
                        };
                        linksChanged = true;
                    } else if (row.clave === 'cv_pdf' && row.url) {
                        this.setJSON(
                            AppConfig.STORAGE_KEYS.CV_META,
                            {
                                type: 'url',
                                url: row.url,
                                fileName: row.titulo || row.url.split('/').pop() || 'Hoja_de_Vida_Steban_Gomez.pdf',
                                updatedAt: new Date().toISOString()
                            },
                            { syncCloud: false }
                        );
                        updatedAny = true;
                    }
                });

                if (linksChanged) {
                    this.setJSON(AppConfig.STORAGE_KEYS.LINKS, linksObj, { syncCloud: false });
                    updatedAny = true;
                }
            }

            if (networkFailure) {
                this.cloudReachable = false;
                this.lastCloudError = this.formatCloudError(networkFailure);
                this.notifySyncStatus({ ok: false, reachable: false, error: this.lastCloudError });
            } else {
                this.cloudReachable = true;
                this.lastCloudError = null;
                this.notifySyncStatus({ ok: true, reachable: true });
            }
        } catch (error) {
            this.cloudReachable = false;
            this.lastCloudError = this.formatCloudError(error);
            this.notifySyncStatus({ ok: false, reachable: false, error: this.lastCloudError });
            console.warn('Error sincronizando datos desde Supabase:', error);
        }

        return updatedAny;
    }

    async ensureAuthenticatedForWrite() {
        if (!this.supabase) {
            return { ok: false, error: 'Cliente Supabase no disponible.' };
        }
        const hasSession = await this.hasActiveSupabaseSession();
        if (!hasSession) {
            const error =
                'Tu sesión de administrador no está autenticada en Supabase. Cierra sesión e inicia de nuevo con tu contraseña oficial.';
            this.lastCloudError = error;
            this.notifySyncStatus({ ok: false, authenticated: false, error });
            return { ok: false, error };
        }
        return { ok: true };
    }

    async syncKeyToCloud(key, value) {
        if (!this.supabase) {
            return { ok: false, error: 'Cliente Supabase no disponible.' };
        }

        try {
            let result = { ok: true };
            if (key === AppConfig.STORAGE_KEYS.PROJECTS && Array.isArray(value)) {
                result = await this.syncProjectsToCloud(value);
            } else if (key === AppConfig.STORAGE_KEYS.TEXTS && value && typeof value === 'object') {
                result = await this.syncTextsToCloud(value);
            } else if (key === AppConfig.STORAGE_KEYS.LINKS && value && typeof value === 'object') {
                result = await this.syncLinksToCloud(value);
            } else if (key === AppConfig.STORAGE_KEYS.CV_META && value && value.url) {
                result = await this.syncCvMetaToCloud(value);
            } else if (key === AppConfig.STORAGE_KEYS.CATEGORIES && Array.isArray(value)) {
                result = await this.syncConfigRowToCloud('config.categories', JSON.stringify(value));
            } else if (key === AppConfig.STORAGE_KEYS.SOFTWARE && Array.isArray(value)) {
                result = await this.syncConfigRowToCloud('config.software_stack', JSON.stringify(value));
            } else if (key === AppConfig.STORAGE_KEYS.ADMIN_PASSWORD && typeof value === 'string') {
                result = await this.syncConfigRowToCloud('config.admin_password', value);
            }

            if (!result.ok) {
                this.lastCloudError = result.error;
                this.notifySyncStatus({ ok: false, error: result.error });
            } else {
                this.cloudReachable = true;
                this.lastCloudError = null;
                this.notifySyncStatus({ ok: true, reachable: true, authenticated: true });
            }
            return result;
        } catch (error) {
            const msg = this.formatCloudError(error);
            this.lastCloudError = msg;
            this.notifySyncStatus({ ok: false, error: msg });
            console.warn(`Error sincronizando "${key}" hacia Supabase:`, error);
            return { ok: false, error: msg };
        }
    }

    async syncConfigRowToCloud(clave, contenido) {
        const authCheck = await this.ensureAuthenticatedForWrite();
        if (!authCheck.ok) return authCheck;

        const table = this.supabaseConfig.TABLES.TEXTS;
        const { error } = await this.supabase.from(table).upsert(
            [
                {
                    clave,
                    contenido: String(contenido ?? ''),
                    seccion: 'config'
                }
            ],
            { onConflict: 'clave' }
        );
        if (error) {
            console.warn(`Error guardando configuración "${clave}" en Supabase:`, error.message);
            return { ok: false, error: this.formatCloudError(error) };
        }
        return { ok: true };
    }

    async seedProjectsIfEmpty(defaultProjects) {
        if (!this.supabase || !Array.isArray(defaultProjects) || defaultProjects.length === 0) return;
        try {
            const { data, error } = await this.supabase
                .from(this.supabaseConfig.TABLES.PROJECTS)
                .select('id')
                .limit(1);
            if (!error && Array.isArray(data) && data.length === 0) {
                await this.syncProjectsToCloud(defaultProjects);
            }
        } catch (err) {
            console.warn('Error verificando semilla inicial de proyectos:', err);
        }
    }

    syncProjectsToCloud(projects) {
        const task = async () => {
            const authCheck = await this.ensureAuthenticatedForWrite();
            if (!authCheck.ok) return authCheck;

            const table = this.supabaseConfig.TABLES.PROJECTS;

            const { error: delError } = await this.supabase
                .from(table)
                .delete()
                .neq('titulo', '__never_match__');

            if (delError) {
                console.warn('No se pudo actualizar tabla proyectos:', delError.message);
                return { ok: false, error: this.formatCloudError(delError) };
            }

            if (projects.length === 0) return { ok: true };

            const payload = projects.map((proj, index) => {
                const is2D = proj.type === '2d' || (!proj.model && !proj.embedUrl) || proj.category === '2d';
                const galleryList =
                    Array.isArray(proj.images) && proj.images.length > 0
                        ? proj.images
                        : proj.image
                        ? [proj.image]
                        : [];
                const enlaceVal = is2D
                    ? `2d-gallery:${JSON.stringify(galleryList)}`
                    : proj.embedUrl || '';

                return {
                    titulo: proj.name,
                    categoria: proj.category || 'otros',
                    imagen_url: proj.image || galleryList[0] || '',
                    modelo_3d_url: is2D ? '' : (proj.model || ''),
                    enlace_proyecto: enlaceVal,
                    descripcion: proj.description || '',
                    orden: index + 1,
                    activo: true
                };
            });

            const { error: insError } = await this.supabase.from(table).insert(payload);
            if (insError) {
                console.warn('Error insertando proyectos en Supabase:', insError.message);
                return { ok: false, error: this.formatCloudError(insError) };
            }
            return { ok: true };
        };

        const run = this._projectSyncQueue.then(task, task);
        this._projectSyncQueue = run.catch(() => {});
        return run;
    }

    async syncTextsToCloud(textsMap) {
        const authCheck = await this.ensureAuthenticatedForWrite();
        if (!authCheck.ok) return authCheck;

        const table = this.supabaseConfig.TABLES.TEXTS;
        const entries = Object.entries(textsMap);

        if (entries.length === 0) return { ok: true };

        const rows = entries.map(([clave, contenido]) => ({
            clave,
            contenido: String(contenido ?? ''),
            seccion: clave.startsWith('about.') ? 'sobre_mi' : 'inicio'
        }));

        const { error } = await this.supabase.from(table).upsert(rows, { onConflict: 'clave' });
        if (error) {
            console.warn('Error guardando textos en Supabase:', error.message);
            return { ok: false, error: this.formatCloudError(error) };
        }
        return { ok: true };
    }

    async deleteTextsFromCloud(keys) {
        const authCheck = await this.ensureAuthenticatedForWrite();
        if (!authCheck.ok) return authCheck;

        if (!Array.isArray(keys) || keys.length === 0) return { ok: true };

        const table = this.supabaseConfig.TABLES.TEXTS;
        const { error } = await this.supabase.from(table).delete().in('clave', keys);
        if (error) {
            console.warn('Error eliminando textos en Supabase:', error.message);
            return { ok: false, error: this.formatCloudError(error) };
        }
        return { ok: true };
    }

    async syncLinksToCloud(linksObj) {
        const authCheck = await this.ensureAuthenticatedForWrite();
        if (!authCheck.ok) return authCheck;

        const table = this.supabaseConfig.TABLES.LINKS;
        const rows = [];

        ['contactBtn', 'emailLink', 'instagramLink'].forEach((clave, idx) => {
            if (linksObj[clave]) {
                rows.push({
                    clave,
                    titulo: linksObj[clave].text || '',
                    url: linksObj[clave].href || '',
                    tipo: clave === 'instagramLink' ? 'red_social' : 'contacto',
                    orden: idx + 10,
                    activo: true
                });
            }
        });

        if (rows.length === 0) return { ok: true };

        const { error } = await this.supabase.from(table).upsert(rows, { onConflict: 'clave' });
        if (error) {
            console.warn('Error guardando enlaces en Supabase:', error.message);
            return { ok: false, error: this.formatCloudError(error) };
        }
        return { ok: true };
    }

    async syncCvMetaToCloud(meta) {
        if (!meta?.url) return { ok: false, error: 'URL de CV vacía.' };
        const authCheck = await this.ensureAuthenticatedForWrite();
        if (!authCheck.ok) return authCheck;

        const table = this.supabaseConfig.TABLES.LINKS;
        const { error } = await this.supabase.from(table).upsert(
            [
                {
                    clave: 'cv_pdf',
                    titulo: meta.fileName || 'Hoja_de_Vida_Steban_Gomez.pdf',
                    url: meta.url,
                    tipo: 'archivo',
                    orden: 1,
                    activo: true
                }
            ],
            { onConflict: 'clave' }
        );
        if (error) {
            console.warn('Error sincronizando enlace de CV en Supabase:', error.message);
            return { ok: false, error: this.formatCloudError(error) };
        }
        return { ok: true };
    }

    readFileAsDataUrl(file) {
        return new Promise((resolve) => {
            if (!file) {
                resolve(null);
                return;
            }
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result || null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(file);
        });
    }

    async uploadAssetToCloud(file, folder = 'proyectos') {
        this.lastUploadError = null;
        if (!file) return null;
        if (!this.supabase) {
            return file.type?.startsWith('image/') ? this.readFileAsDataUrl(file) : null;
        }

        const authCheck = await this.ensureAuthenticatedForWrite();
        if (!authCheck.ok) {
            this.lastUploadError = authCheck.error;
            return null;
        }

        const bucket = this.supabaseConfig.BUCKET;
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const filePath = `${folder}/${Date.now()}_${safeName}`;

        try {
            const { error: uploadError } = await this.supabase.storage
                .from(bucket)
                .upload(filePath, file, {
                    cacheControl: '3600',
                    upsert: true,
                    contentType: file.type || 'application/octet-stream'
                });

            if (uploadError) {
                this.lastUploadError = this.formatCloudError(uploadError);
                console.warn(`No se pudo subir el archivo a Supabase Storage (${folder}):`, uploadError.message);
                return null;
            }

            const { data } = this.supabase.storage.from(bucket).getPublicUrl(filePath);
            return data?.publicUrl || null;
        } catch (err) {
            this.lastUploadError = this.formatCloudError(err);
            console.warn(`Error de red subiendo archivo a Supabase Storage (${folder}):`, err);
            return null;
        }
    }

    async uploadCvToCloud(file) {
        const publicUrl = await this.uploadAssetToCloud(file, 'cv');
        if (publicUrl) {
            const syncRes = await this.syncCvMetaToCloud({
                fileName: file.name,
                url: publicUrl
            });
            if (!syncRes.ok) {
                this.lastUploadError = syncRes.error;
                return null;
            }
        }
        return publicUrl;
    }

    openCvDatabase() {
        return new Promise((resolve, reject) => {
            if (!window.indexedDB) {
                reject(new Error('IndexedDB no soportado'));
                return;
            }
            const request = indexedDB.open(this.dbConfig.NAME, this.dbConfig.VERSION);
            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(this.dbConfig.STORE)) {
                    db.createObjectStore(this.dbConfig.STORE);
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async saveCvFile(fileData) {
        const db = await this.openCvDatabase();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.dbConfig.STORE, 'readwrite');
            const store = tx.objectStore(this.dbConfig.STORE);
            store.put(fileData, this.dbConfig.RECORD_KEY);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async getCvFile() {
        const db = await this.openCvDatabase();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.dbConfig.STORE, 'readonly');
            const store = tx.objectStore(this.dbConfig.STORE);
            const req = store.get(this.dbConfig.RECORD_KEY);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        });
    }
}
