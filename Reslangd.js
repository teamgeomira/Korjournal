(function () {
    'use strict';

    const TIDBOK_CONFIG = {
        apiKey: "AIzaSyAI-VxrbSC-d1WscOkpY9d8NaEUgdjneeE",
        authDomain: "tidbok-df555.firebaseapp.com",
        databaseURL: "https://tidbok-df555-default-rtdb.europe-west1.firebasedatabase.app",
        projectId: "tidbok-df555",
        storageBucket: "tidbok-df555.firebasestorage.app",
        messagingSenderId: "467331966400",
        appId: "1:467331966400:web:abb6949a76918f2eb8d425"
    };

    const SK_EMAIL = 'reslangd_tidbok_email';
    const SK_PASS = 'reslangd_tidbok_pass';
    const SK_UID = 'reslangd_tidbok_uid';
    const SK_REMEMBER = 'reslangd_remember_me';

    let tidbokApp = null;
    let tidbokDb = null;
    let tidbokAuth = null;
    let tidbokUid = null;
    let authenticated = false;
    let analysisRows = [];
    let activeFilter = null; // vald flik i resultatlistan
    let cachedProjects = [];
    let cachedAddresses = [];
    let cachedVehicles = [];

    const log = (...a) => console.log('✨ Reslängd:', ...a);
    const warn = (...a) => console.warn('Reslängd:', ...a);
    const err = (...a) => console.error('Reslängd:', ...a);

    function rememberEnabled() {
        const v = localStorage.getItem(SK_REMEMBER);
        return v === null ? true : v === '1';
    }

    function setRemember(value) {
        localStorage.setItem(SK_REMEMBER, value ? '1' : '0');
    }

    function getStored(key) {
        if (rememberEnabled()) {
            return localStorage.getItem(key) || sessionStorage.getItem(key);
        }
        return sessionStorage.getItem(key) || localStorage.getItem(key);
    }

    function setStored(key, value) {
        if (rememberEnabled()) {
            localStorage.setItem(key, value);
            sessionStorage.removeItem(key);
        } else {
            sessionStorage.setItem(key, value);
            localStorage.removeItem(key);
        }
    }

    function removeStored(key) {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
    }

    function moveStorageToCurrent() {
        if (rememberEnabled()) {
            [SK_EMAIL, SK_PASS, SK_UID].forEach(k => {
                const v = sessionStorage.getItem(k);
                if (v) { localStorage.setItem(k, v); sessionStorage.removeItem(k); }
            });
        } else {
            [SK_EMAIL, SK_PASS, SK_UID].forEach(k => {
                const v = localStorage.getItem(k);
                if (v) { sessionStorage.setItem(k, v); localStorage.removeItem(k); }
            });
        }
    }

    function initTidbokFirebase() {
        try {
            try { tidbokApp = firebase.app('tidbok-secondary'); }
            catch (e) { tidbokApp = firebase.initializeApp(TIDBOK_CONFIG, 'tidbok-secondary'); }
            tidbokDb = tidbokApp.database();
            tidbokAuth = tidbokApp.auth();

            // SÄKERHET: lösenord sparas aldrig. Ta bort lösenord som äldre versioner sparat.
            removeStored(SK_PASS);
            // Firebase håller själv sessionen (LOCAL = kom ihåg, SESSION = bara denna flik).
            const P = firebase.auth.Auth.Persistence;
            tidbokAuth.setPersistence(rememberEnabled() ? P.LOCAL : P.SESSION).catch(() => {});
            tidbokAuth.onAuthStateChanged(function (u) {
                if (u) {
                    tidbokUid = u.uid;
                    authenticated = true;
                    setStored(SK_UID, u.uid);
                    if (u.email) setStored(SK_EMAIL, u.email);
                    log('✓ Tidbok-session aktiv:', u.email);
                } else {
                    tidbokUid = null;
                    authenticated = false;
                }
                scheduleAlarm();
            });
            log('Firebase kopplad (sekundär app)');
            return true;
        } catch (e) {
            err('Kunde inte initiera Firebase:', e);
            return false;
        }
    }

    async function signInToTidbok(email, password) {
        const P = firebase.auth.Auth.Persistence;
        try { await tidbokAuth.setPersistence(rememberEnabled() ? P.LOCAL : P.SESSION); } catch (e) {}
        const cred = await tidbokAuth.signInWithEmailAndPassword(email, password);
        tidbokUid = cred.user.uid;
        authenticated = true;
        setStored(SK_EMAIL, email);
        setStored(SK_UID, tidbokUid);
        return tidbokUid;
    }

    function signOutFromTidbok() {
        if (tidbokAuth) tidbokAuth.signOut();
        tidbokUid = null;
        authenticated = false;
        removeStored(SK_EMAIL);
        removeStored(SK_PASS);
        removeStored(SK_UID);
    }

    function normalizeText(str) {
        return String(str || '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[.,;:_\-()\[\]\/\\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    // Ord med siffror (2A, 3A, 7300) skiljer projekt med snarlika namn åt.
    function digitTokens(str) {
        return str.split(' ').filter(x => /\d/.test(x));
    }

    function fuzzyScore(a, b) {
        const split = s => normalizeText(s).replace(/([a-z])(\d)/g, '$1 $2');
        const na = split(a);
        const nb = split(b);
        if (!na || !nb) return 0;
        if (na.replace(/ /g, '') === nb.replace(/ /g, '')) return 1.0;

        // "Etapp 2A" och "Etapp 3A" är olika projekt även om resten av namnet är lika.
        const da = digitTokens(na);
        const db = digitTokens(nb);
        if (da.some(x => !db.includes(x)) && db.some(x => !da.includes(x))) return 0;

        if (na.includes(nb) || nb.includes(na)) return 0.9;
        const words = s => new Set(s.split(' ').filter(x => x.length > 2 || /\d/.test(x)));
        const ta = words(na);
        const tb = words(nb);
        let overlap = 0;
        for (const t of ta) if (tb.has(t)) overlap++;
        return Math.min(0.85, overlap / Math.max(ta.size || 1, tb.size || 1));
    }

    function findMatchingKorjournalProject(tidbokProject, kjProjectsList) {
        if (!kjProjectsList || !kjProjectsList.length || !tidbokProject) return null;

        let best = null;
        let bestScore = 0;
        for (const p of kjProjectsList) {
            const s = fuzzyScore(tidbokProject.name, p.name);
            if (s > bestScore) { bestScore = s; best = p; }
        }
        if (best && bestScore >= 0.9) {
            return { project: best, confidence: 'high', score: bestScore };
        }

        // Samma projektkod är säkrare än ett namn som bara delvis stämmer.
        const tidbokCode = normalizeText(tidbokProject.code);
        if (tidbokCode) {
            const byCode = kjProjectsList.find(p => normalizeText(p.code) === tidbokCode);
            if (byCode) return { project: byCode, confidence: 'code', score: 1.0 };
        }

        if (best && bestScore >= 0.5) {
            return { project: best, confidence: 'medium', score: bestScore };
        }
        return null;
    }

    // ---- Revision: vem körde vilket fordon till vilket projekt en viss dag ----

    // Lokalt datum (ÅÅÅÅ-MM-DD), så att resor sparade vid lokal midnatt hamnar på rätt dag.
    function tripDay(trip) {
        const d = new Date(trip.datum);
        if (!trip.datum || isNaN(d)) return '';
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function isMyTrip(trip) {
        if (!currentUser) return false;
        if (trip.created_by_uid) return trip.created_by_uid === currentUser.uid;
        return normalizeText(trip.created_by) === normalizeText(currentUser.email);
    }

    function tripUserLabel(trip) {
        return String(trip.created_by || 'okänd användare').split('@')[0];
    }

    function tripProjectName(trip) {
        const p = cachedProjects.find(x => x.code === trip.projekt);
        return (p && p.name) || trip.projektNamn || '';
    }

    function tripProjectLabel(trip) {
        return [trip.projekt, tripProjectName(trip)].filter(Boolean).join(' - ') || 'utan projekt';
    }

    function tripCoversProject(trip, kjProject) {
        if (!trip.projekt) return false;
        if (trip.projekt === kjProject.code) return true;
        return fuzzyScore(tripProjectName(trip), kjProject.name) >= 0.9;
    }

    let dayIndex = { source: null, size: 0, byDay: new Map() };

    async function getTripsOnDay(date) {
        const allTrips = await ensureTripsLoaded();
        // Index per dag, byggs om när reselistan har ändrats.
        if (dayIndex.source !== allTrips || dayIndex.size !== allTrips.length) {
            const byDay = new Map();
            allTrips.forEach(t => {
                const day = t ? tripDay(t) : '';
                if (!day) return;
                if (!byDay.has(day)) byDay.set(day, []);
                byDay.get(day).push(t);
            });
            dayIndex = { source: allTrips, size: allTrips.length, byDay: byDay };
        }
        return dayIndex.byDay.get(date) || [];
    }

    // Alla resor, oavsett användare och fordon, som täcker projektet den dagen. Egna först.
    function findCoveringTrips(dayTrips, kjProject) {
        return dayTrips
            .filter(t => tripCoversProject(t, kjProject))
            .sort((a, b) => isMyTrip(b) - isMyTrip(a));
    }

    // Vilka resor täcker raden? Har Tidbok flera projekt samma dag räknas det som en lång
    // rutt: en egen resa den dagen, eller någons resa till ett av projekten, täcker alla.
    function findRowCover(row, dayTrips) {
        const direct = row.kjMatch ? findCoveringTrips(dayTrips, row.kjMatch) : [];
        if (direct.length || !row.multiProject) return { trips: direct, byDay: false };
        const trips = dayTrips
            .filter(t => isMyTrip(t) || row.dayMatches.some(p => tripCoversProject(t, p)))
            .sort((a, b) => isMyTrip(b) - isMyTrip(a));
        return { trips: trips, byDay: trips.length > 0 };
    }

    // Andras resor med fordonet den dagen. Tom lista = fordonet är ledigt för mig.
    function othersUsingVehicle(dayTrips, regnr) {
        const used = dayTrips.filter(t => t.bil === regnr);
        return used.some(isMyTrip) ? [] : used;
    }

    function describeUse(useTrips) {
        return Array.from(new Set(useTrips.map(tripUserLabel))).join(', ');
    }

    async function fetchTidbokData(uid, dateFrom, dateTo) {
        if (!authenticated) throw new Error('Inte inloggad på Tidbok');

        const [projSnap, compSnap, recSnap] = await Promise.all([
            tidbokDb.ref('users/' + uid + '/projects').once('value'),
            tidbokDb.ref('users/' + uid + '/companies').once('value'),
            tidbokDb.ref('users/' + uid + '/records').once('value')
        ]);

        const projects = projSnap.val() || {};
        const companies = compSnap.val() || {};
        const allRecords = recSnap.val() || {};

        const fromDate = dateFrom ? new Date(dateFrom + 'T00:00:00') : null;
        const toDate = dateTo ? new Date(dateTo + 'T23:59:59') : null;

        const records = [];
        Object.entries(allRecords).forEach(([id, rec]) => {
            if (!rec || !rec.date) return;
            const recDate = new Date(rec.date + 'T12:00:00');
            if (fromDate && recDate < fromDate) return;
            if (toDate && recDate > toDate) return;

            const project = rec.projectId ? projects[rec.projectId] : null;
            const company = project && project.companyId ? companies[project.companyId] : null;

            records.push(Object.assign({}, rec, {
                id: id,
                project: project ? Object.assign({}, project, { id: rec.projectId }) : null,
                company: company ? Object.assign({}, company, { id: project.companyId }) : null
            }));
        });

        records.sort((a, b) => new Date(b.date) - new Date(a.date));
        return { records: records, projects: projects, companies: companies };
    }

    async function ensureProjectsLoaded() {
        if (typeof projects !== 'undefined' && Array.isArray(projects) && projects.length) {
            cachedProjects = projects;
            return projects;
        }
        if (cachedProjects.length) return cachedProjects;
        try {
            const snap = await database.ref('projects').once('value');
            const arr = [];
            snap.forEach(c => { const p = c.val(); p.id = c.key; arr.push(p); });
            cachedProjects = arr;
            return arr;
        } catch (e) { err('load projects:', e.message); return []; }
    }

    async function ensureTripsLoaded() {
        if (typeof trips !== 'undefined' && Array.isArray(trips) && trips.length) return trips;
        try {
            const snap = await database.ref('trips').once('value');
            const arr = [];
            snap.forEach(c => { const t = c.val(); t.id = c.key; arr.push(t); });
            return arr;
        } catch (e) { err('load trips:', e.message); return []; }
    }

    async function ensureVehiclesLoaded() {
        if (typeof vehicles !== 'undefined' && Array.isArray(vehicles) && vehicles.length) {
            cachedVehicles = vehicles;
            return vehicles;
        }
        if (cachedVehicles.length) return cachedVehicles;
        try {
            const snap = await database.ref('vehicles').once('value');
            const arr = [];
            snap.forEach(c => { const v = c.val(); v.id = c.key; arr.push(v); });
            cachedVehicles = arr;
            return arr;
        } catch (e) { err('load vehicles:', e.message); return []; }
    }

    async function ensureAddressesLoaded() {
        if (typeof addresses !== 'undefined' && Array.isArray(addresses) && addresses.length) {
            cachedAddresses = addresses;
            return addresses;
        }
        if (cachedAddresses.length) return cachedAddresses;
        try {
            const snap = await database.ref('addresses').once('value');
            const arr = [];
            snap.forEach(c => { const a = c.val(); a.id = c.key; arr.push(a); });
            cachedAddresses = arr;
            return arr;
        } catch (e) { err('load addresses:', e.message); return []; }
    }

    async function getLastKmForVehicle(vehicleReg) {
        if (!vehicleReg) return 0;
        if (typeof vehiclesLastKm !== 'undefined' && vehiclesLastKm[vehicleReg]) {
            return vehiclesLastKm[vehicleReg].km;
        }
        const allTrips = await ensureTripsLoaded();
        const vTrips = allTrips.filter(t => t.bil === vehicleReg)
            .sort((a, b) => new Date(b.datum) - new Date(a.datum));
        if (vTrips.length) return vTrips[0].km_stop;

        const vList = await ensureVehiclesLoaded();
        const v = vList.find(x => x.regnr === vehicleReg);
        return v ? (v.last_km || v.initialKm || 0) : 0;
    }

    async function getLastTripForProject(kjProject, vehicleReg) {
        if (!kjProject) return null;
        const allTrips = await ensureTripsLoaded();
        const allProjects = await ensureProjectsLoaded();
        const codeToName = {};
        allProjects.forEach(p => { codeToName[p.code] = p.name; });

        const scored = allTrips
            .filter(t => t.projekt && t.reslangd >= 0)
            .map(t => {
                const name = codeToName[t.projekt] || t.projektNamn;
                const score = t.projekt === kjProject.code ? 1.0 : fuzzyScore(name, kjProject.name);
                return {
                    trip: t,
                    score: score,
                    sameVehicle: !!(vehicleReg && t.bil === vehicleReg)
                };
            })
            .filter(x => x.score >= 0.5);

        if (!scored.length) return null;

        scored.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (a.sameVehicle !== b.sameVehicle) return a.sameVehicle ? -1 : 1;
            return new Date(b.trip.datum) - new Date(a.trip.datum);
        });
        return scored[0].trip;
    }

    async function getLastTripByUser(userUid) {
        if (!userUid) return null;
        const allTrips = await ensureTripsLoaded();
        const userTrips = allTrips
            .filter(t => t.created_by_uid === userUid && t.bil)
            .sort((a, b) => new Date(b.datum) - new Date(a.datum));
        return userTrips.length ? userTrips[0] : null;
    }

    // Föreslår fordon för raden. Ett fordon som en annan användare körde den dagen
    // (oavsett projekt) hoppas över, och nästa lediga fordon får komplettera resan.
    async function resolveVehicleForRow(row, userChoice, templateTrip) {
        const dayTrips = await getTripsOnDay(row.date);
        const vList = await ensureVehiclesLoaded();
        const candidates = [];
        const add = (regnr, reason) => {
            if (regnr && !candidates.some(c => c.regnr === regnr)) candidates.push({ regnr: regnr, reason: reason });
        };

        add(userChoice, 'vald av användaren');

        const mineToday = dayTrips.find(t => t.bil && isMyTrip(t));
        if (mineToday) add(mineToday.bil, 'ditt fordon samma dag');

        if (templateTrip) add(templateTrip.bil, 'senaste resan för samma projekt');

        const userTrip = await getLastTripByUser(currentUser ? currentUser.uid : null);
        if (userTrip) add(userTrip.bil, 'ditt senaste fordon');

        const mainSel = document.getElementById('mainVehicleSelect');
        if (mainSel && mainSel.value) {
            const v = vList.find(x => x.id === mainSel.value);
            if (v) add(v.regnr, 'huvudval i formuläret');
        }

        const bilSel = document.getElementById('bil');
        if (bilSel) add(bilSel.value, 'valt i tripFormuläret');

        // Övriga fordon, senast använda först.
        const lastUsed = {};
        (await ensureTripsLoaded()).forEach(t => {
            const time = new Date(t.datum).getTime() || 0;
            if (t.bil && time > (lastUsed[t.bil] || 0)) lastUsed[t.bil] = time;
        });
        vList.slice()
            .sort((a, b) => (lastUsed[b.regnr] || 0) - (lastUsed[a.regnr] || 0))
            .forEach(v => add(v.regnr, 'ledigt fordon'));

        if (!candidates.length) return { regnr: '', reason: 'inget fordon tillgängligt' };

        const free = candidates.find(c => !othersUsingVehicle(dayTrips, c.regnr).length);
        if (!free) return { regnr: '', reason: 'alla fordon användes av andra denna dag – välj manuellt' };
        if (free === candidates[0]) return free;

        const first = candidates[0].regnr;
        return {
            regnr: free.regnr,
            reason: first + ' användes av ' + describeUse(othersUsingVehicle(dayTrips, first)) + ' → ' + free.regnr + ' är ledig'
        };
    }

    async function buildRowDefaults(row, userChoiceVehicle) {
        const projectTrip = row.kjMatch ? await getLastTripForProject(row.kjMatch, userChoiceVehicle) : null;
        const vehicleInfo = await resolveVehicleForRow(row, userChoiceVehicle, projectTrip);
        // Sträcka och adresser hämtas helst från det föreslagna fordonets egen historik.
        const template = row.kjMatch ? await getLastTripForProject(row.kjMatch, vehicleInfo.regnr) : null;

        let reslangd = 10;
        if (template && template.reslangd > 0) reslangd = template.reslangd;

        return {
            vehicle: vehicleInfo.regnr,
            vehicleReason: vehicleInfo.reason,
            reslangd: reslangd,
            startAddr: template ? (template.start_adress || '') : '',
            syfteAddr: template ? (template.syfte_adress || '') : '',
            slutAddr: template ? (template.slut_adress || '') : '',
            syfteText: (template && template.syfte_text) || 'Mätkonsultuppdrag',
            template: template
        };
    }

    function insertButton() {
        const form = document.getElementById('tripForm');
        if (!form) return warn('#tripForm saknas');
        const submitBtn = form.querySelector('button[type="submit"]');
        if (!submitBtn) return;
        const row = submitBtn.parentElement;
        if (document.getElementById('autoFillTidbokBtn')) return;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'autoFillTidbokBtn';
        btn.className = 'px-5 py-2 text-sm font-medium rounded-lg transition-all duration-200';
        btn.style.cssText = 'background: linear-gradient(135deg, #8b5cf6, #ec4899); color: white; box-shadow: 0 4px 15px rgba(139, 92, 246, 0.3); display: flex; align-items: center; gap: 6px;';
        btn.innerHTML = '<span style="font-size:15px;">✨</span><span>Ange Reslängd automatik</span>';
        btn.addEventListener('mouseenter', () => {
            btn.style.transform = 'translateY(-2px)';
            btn.style.boxShadow = '0 8px 20px rgba(139, 92, 246, 0.4)';
        });
        btn.addEventListener('mouseleave', () => {
            btn.style.transform = 'translateY(0)';
            btn.style.boxShadow = '0 4px 15px rgba(139, 92, 246, 0.3)';
        });
        btn.addEventListener('click', openAutoModal);

        row.insertBefore(btn, row.firstChild);
        log('Knapp tillagd');
    }

    const FILTERS = [
        { key: 'missing', icon: '⚠️', label: 'saknas', css: 'bg-amber-100 text-amber-800', title: 'Dagar utan registrerad resa: ingen har kört till projektet och du har ingen annan resa den dagen.' },
        { key: 'check', icon: '🔎', label: 'att kontrollera', css: 'bg-orange-100 text-orange-800', title: 'Tidbok har bara ett projekt den dagen, men din resa är registrerad på ett annat projekt.' },
        { key: 'mine', icon: '✅', label: 'registrerade av dig', css: 'bg-green-100 text-green-800', title: 'Täckt av din egen resa. Flera projekt samma dag räknas som en lång resa.' },
        { key: 'others', icon: '👥', label: 'registrerade av andra', css: 'bg-purple-100 text-purple-800', title: 'Projektet är täckt av en annan användares resa.' },
        { key: 'dismissed', icon: '🚫', label: 'ingen resa behövs', css: 'bg-gray-100 text-gray-600', title: 'Dagar du har markerat som "ingen resa behövs". De ger inget larm.' },
        { key: 'selected', icon: '☑️', label: 'valda', css: 'bg-blue-100 text-blue-800', title: 'Rader som är markerade för generering.' },
        { key: 'all', icon: '📋', label: 'totalt', css: 'bg-gray-200 text-gray-800', title: 'Alla rader i perioden, även Tidbok-poster utan projekt (kräver ingen resa).' }
    ];

    // "Ingen resa behövs" sparas per användare i databasen, så att larmet tystnar på alla enheter.
    let dismissed = {};
    let dismissedLoaded = false;

    function dismissKey(row) {
        return row.date + '_' + String((row.tidbokProject && row.tidbokProject.id) || 'none').replace(/[.#$\[\]\/]/g, '-');
    }

    function dismissRef() { return database.ref('userDefaults/' + currentUser.uid + '_ingenResa'); }

    // Lokal kopia: används om databasen inte tillåter skrivning, och skickas upp när det går.
    function localDismissed(value) {
        const k = 'reslangd_ingen_resa_' + currentUser.uid;
        try {
            if (value) localStorage.setItem(k, JSON.stringify(value));
            return JSON.parse(localStorage.getItem(k) || '{}') || {};
        } catch (e) { return {}; }
    }

    async function loadDismissed() {
        if (dismissedLoaded || !currentUser) return;
        const local = localDismissed();
        let remote = {};
        try {
            remote = (await dismissRef().once('value')).val() || {};
            const pending = {};
            Object.keys(local).forEach(k => { if (!remote[k]) pending[k] = local[k]; });
            if (Object.keys(pending).length) await dismissRef().update(pending);
            localDismissed({}); // allt finns nu i databasen
        } catch (e) { warn('ingen resa (lokal kopia används):', e.message); }
        dismissed = Object.assign({}, remote, local);
        dismissedLoaded = true;
    }

    async function setDismissed(row, on) {
        const k = dismissKey(row);
        const local = localDismissed();
        try {
            await dismissRef().child(k).set(on ? new Date().toISOString() : null);
            delete local[k];
            localDismissed(local);
        } catch (e) {
            warn('ingen resa sparas lokalt:', e.message);
            if (on) local[k] = new Date().toISOString(); else delete local[k];
            if (!!localDismissed(local)[k] !== on) {
                showReslangdAlert('Kunde inte spara: ' + e.message, 'error');
                return;
            }
            showReslangdAlert(on ? '✅ Sparat i den här webbläsaren' : '✅ Ångrat', 'success');
        }
        if (on) dismissed[k] = true; else delete dismissed[k];
        row.dismissed = on;
        if (on) row.selected = false;
        renderAnalysisTable();
        scheduleAlarm();
    }

    function rowStatus(row) {
        if (row.kjTrip) return isMyTrip(row.kjTrip) ? 'mine' : 'others';
        if (!row.tidbokProject) return 'noproject';
        if (row.dismissed) return 'dismissed';
        return row.dayTrips.some(isMyTrip) ? 'check' : 'missing';
    }

    function rowInFilter(row, key) {
        if (key === 'all') return true;
        if (key === 'selected') return !!row.selected;
        return rowStatus(row) === key;
    }

    function updateTabs() {
        document.querySelectorAll('.tidbok-tab').forEach(function (btn) {
            const f = FILTERS.find(function (x) { return x.key === btn.dataset.filter; });
            const count = analysisRows.filter(function (r) { return rowInFilter(r, f.key); }).length;
            const active = f.key === activeFilter;
            btn.textContent = f.icon + ' ' + count + ' ' + f.label;
            btn.setAttribute('aria-selected', active ? 'true' : 'false');
            btn.style.cssText = 'cursor:pointer;' + (active ? 'box-shadow:0 0 0 2px currentColor;' : 'opacity:0.7;');
        });
    }

    // Visar bara raderna i vald flik. Markeringar i andra flikar behålls.
    function applyFilter(key) {
        activeFilter = key;
        let visible = 0;
        document.querySelectorAll('#tidbokResultsContainer tr[data-row-idx]').forEach(function (tr) {
            const show = rowInFilter(analysisRows[parseInt(tr.dataset.rowIdx, 10)], key);
            tr.style.display = show ? '' : 'none';
            if (show) visible++;
        });
        const empty = document.getElementById('tidbokFilterEmpty');
        if (empty) empty.style.display = visible ? 'none' : '';
        document.getElementById('tidbokFilterHelp').textContent = FILTERS.find(function (f) { return f.key === key; }).title;
        document.getElementById('tidbokSelectAll').checked = false;
        updateTabs();
    }

    function dismissButton(row, idx) {
        return '<button type="button" class="row-dismiss text-xs px-2 py-1 mb-1 rounded bg-gray-200 hover:bg-gray-300 text-gray-700 font-medium" data-idx="' + idx + '">' +
            (row.dismissed ? 'Ångra' : 'Ingen resa behövs') + '</button>';
    }

    function unmatchedText(row) {
        if (!row.tidbokProject) return 'Tidbok-post utan projekt – ingen resa krävs';
        const mine = row.dayTrips.filter(isMyTrip);
        const went = mine.length
            ? 'Du har en resa denna dag: ' + escapeHtml(mine.map(function (t) { return (t.bil || '?') + ' → ' + tripProjectLabel(t); }).join(', ')) + '. '
            : 'Ingen resa registrerad. ';
        return '✗ ' + went + 'Projektet finns inte i Körjournal — skapa det först';
    }

    // Förklarar i klartext varför raden inte räknas som registrerad.
    function describeMissing(row) {
        const project = escapeHtml(row.kjMatch.name);
        const mine = row.dayTrips.filter(isMyTrip);
        const others = row.dayTrips.filter(function (t) { return !isMyTrip(t); });
        let html = '';
        if (mine.length) {
            const went = mine.map(function (t) { return (t.bil || '?') + ' till ' + tripProjectLabel(t); }).join(', ');
            html += '<div class="text-orange-700 mt-1">Du körde ' + escapeHtml(went) + ' denna dag. Tidbok har bara ' + project + ' – kontrollera om resan har fel projekt eller om en resa saknas.</div>';
        } else {
            html += '<div class="text-amber-700 mt-1">Varken du eller någon annan har registrerat en resa till ' + project + ' denna dag.</div>';
            if (row.multiProject) html += '<div class="text-gray-500">Flera projekt denna dag – en resa räcker för alla.</div>';
        }
        if (others.length) {
            html += '<details class="text-gray-500 mt-1"><summary style="cursor:pointer;">Andras resor samma dag (' + others.length + ')</summary>';
            others.forEach(function (t) {
                html += '<div>' + escapeHtml(tripUserLabel(t) + ': ' + (t.bil || '?') + ' → ' + tripProjectLabel(t)) + '</div>';
            });
            html += '</details>';
        }
        return html;
    }

    function insertModal() {
        if (document.getElementById('autoFillTidbokModal')) return;

        const html = [
            '<div id="autoFillTidbokModal" class="modal">',
            '  <div class="modal-content" style="max-width: 1400px;">',
            '    <span class="close" onclick="closeModal(\'autoFillTidbokModal\')">&times;</span>',
            '    <h2 class="text-xl font-bold text-gray-800 mb-1">',
            '      <span style="font-size:20px;">✨</span> Ange Reslängd automatik',
            '    </h2>',
            '    <p class="text-sm text-gray-600 mb-4">',
            '      Jämför dina Tidbok-poster mot alla användares resor i körjournalen. Alla fält är redigerbara innan du genererar.',
            '    </p>',

            '    <div id="tidbokSetupSection">',
            '      <div class="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-4">',
            '        <h3 class="font-semibold text-blue-800 mb-2">Anslut till Tidbok</h3>',
            '        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">',
            '          <input type="email" id="tidbokEmailInput" placeholder="E-post" class="input-enhanced w-full text-sm" style="padding:10px 14px;">',
            '          <input type="password" id="tidbokPasswordInput" placeholder="Lösenord" class="input-enhanced w-full text-sm" style="padding:10px 14px;">',
            '        </div>',
            '        <div class="flex items-center gap-2 mb-3">',
            '          <input type="checkbox" id="tidbokRememberMe" checked style="width:16px;height:16px;cursor:pointer;">',
            '          <label for="tidbokRememberMe" class="text-xs text-blue-700 cursor-pointer select-none font-medium">Kom ihåg mig på denna enhet</label>',
            '        </div>',
            '        <div class="flex gap-2">',
            '          <button type="button" id="tidbokConnectBtn" class="btn-gradient-primary text-sm px-4">Anslut</button>',
            '          <button type="button" id="tidbokDisconnectBtn" class="text-sm px-4 py-2 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-700 font-medium hidden">Koppla från</button>',
            '        </div>',
            '        <div id="tidbokConnectStatus" class="mt-2 text-xs"></div>',
            '      </div>',
            '    </div>',

            '    <div id="tidbokResultsSection" class="hidden">',
            '      <div class="bg-gray-50 rounded-lg p-3 mb-3 flex flex-wrap items-center gap-3">',
            '        <label class="text-sm font-medium text-gray-700">Period:</label>',
            '        <input type="date" id="tidbokDateFrom" class="input-enhanced text-sm" style="padding:6px 10px;">',
            '        <input type="date" id="tidbokDateTo" class="input-enhanced text-sm" style="padding:6px 10px;">',
            '        <button type="button" id="tidbokAnalyzeBtn" class="text-sm px-4 py-1.5 rounded bg-purple-500 text-white hover:bg-purple-600 font-medium">🔍 Analysera</button>',
            '        <button type="button" id="tidbokFromStartBtn" class="text-sm px-4 py-1.5 rounded bg-white border border-purple-400 text-purple-700 hover:bg-purple-50 font-medium">⏮ Från början</button>',
            '        <span id="tidbokUidLabel" class="text-xs text-gray-500 ml-auto"></span>',
            '      </div>',

            '      <div class="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">',
            '        <div class="bg-blue-50 border border-blue-200 rounded-lg p-3">',
            '          <div class="flex items-center gap-2">',
            '            <span style="font-size:16px;">🚗</span>',
            '            <label class="text-sm font-medium text-gray-700">Standardfordon:</label>',
            '            <select id="tidbokVehicleSelect" class="input-enhanced text-sm flex-1" style="padding:6px 10px;">',
            '              <option value="">Auto (från historik)</option>',
            '            </select>',
            '          </div>',
            '          <div class="text-xs text-gray-500 mt-1">Kan ändras per rad i tabellen</div>',
            '        </div>',
            '        <div class="bg-purple-50 border border-purple-200 rounded-lg p-3 flex items-center gap-2">',
            '          <input type="checkbox" id="tidbokSelectAll" style="width:16px;height:16px;cursor:pointer;">',
            '          <label for="tidbokSelectAll" class="text-sm text-purple-800 font-medium cursor-pointer select-none">Välj alla i fliken</label>',
            '        </div>',
            '        <div class="bg-amber-50 border border-amber-200 rounded-lg p-3 flex items-center gap-2">',
            '          <button type="button" id="tidbokResetAllBtn" class="text-xs px-3 py-1.5 rounded bg-amber-500 hover:bg-amber-600 text-white font-medium">↻ Återställ alla rader</button>',
            '          <span class="text-xs text-amber-800">Återställer från historik</span>',
            '        </div>',
            '      </div>',

            '      <div id="tidbokSummary" class="mb-3 hidden">',
            '        <div class="flex flex-wrap gap-2 text-xs" role="tablist">',
            FILTERS.map(function (f) {
                return '<button type="button" role="tab" class="tidbok-tab px-3 py-1.5 rounded-full font-medium ' + f.css + '" data-filter="' + f.key + '" title="' + f.title + '"></button>';
            }).join(''),
            '        </div>',
            '        <div id="tidbokFilterHelp" class="text-xs text-gray-600 mt-2"></div>',
            '      </div>',

            '      <div id="tidbokResultsContainer"></div>',

            '      <div class="mt-4 pt-4 border-t flex flex-wrap justify-between items-center gap-3">',
            '        <span id="tidbokGenStatus" class="text-sm text-gray-600"></span>',
            '        <div class="flex gap-2">',
            '          <button type="button" id="tidbokCancelGenBtn" class="px-5 py-2 text-sm bg-gray-200 hover:bg-gray-300 text-gray-800 rounded-lg font-medium">Avbryt</button>',
            '          <button type="button" id="tidbokGenerateBtn" class="px-5 py-2 text-sm btn-gradient-success font-medium disabled:opacity-50 disabled:cursor-not-allowed" disabled>✅ Generera valda</button>',
            '        </div>',
            '      </div>',
            '    </div>',

            '    <div class="mt-6 pt-4 border-t flex justify-end">',
            '      <button type="button" onclick="closeModal(\'autoFillTidbokModal\')" class="px-5 py-2 text-sm bg-gray-200 hover:bg-gray-300 text-gray-800 rounded-lg font-medium">Stäng</button>',
            '    </div>',
            '  </div>',
            '</div>'
        ].join('\n');

        document.body.insertAdjacentHTML('beforeend', html);

        document.getElementById('tidbokConnectBtn').addEventListener('click', onConnectClick);
        document.getElementById('tidbokDisconnectBtn').addEventListener('click', onDisconnectClick);
        document.getElementById('tidbokAnalyzeBtn').addEventListener('click', analyze);
        document.getElementById('tidbokFromStartBtn').addEventListener('click', function () {
            document.getElementById('tidbokDateFrom').value = '';
            analyze();
        });
        document.getElementById('tidbokGenerateBtn').addEventListener('click', generateSelected);
        document.getElementById('tidbokResetAllBtn').addEventListener('click', resetAllRows);
        document.getElementById('tidbokCancelGenBtn').addEventListener('click', function () {
            closeModal('autoFillTidbokModal');
        });
        document.getElementById('tidbokSelectAll').addEventListener('change', function (e) {
            const checked = e.target.checked;
            document.querySelectorAll('.row-checkbox:not(:disabled)').forEach(function (cb) {
                const row = analysisRows[parseInt(cb.dataset.idx, 10)];
                if (!rowInFilter(row, activeFilter)) return;
                // I fliken "totalt" markeras inte rader som först ska kontrolleras.
                if (checked && activeFilter === 'all' && ['check', 'dismissed'].includes(rowStatus(row))) return;
                cb.checked = checked;
                updateRowVisual(cb.closest('tr'), checked);
            });
            updateGenerateBtn();
        });

        document.querySelectorAll('.tidbok-tab').forEach(function (btn) {
            btn.addEventListener('click', function () { applyFilter(this.dataset.filter); });
        });

        const rememberCb = document.getElementById('tidbokRememberMe');
        rememberCb.checked = rememberEnabled();
        rememberCb.addEventListener('change', function () {
            setRemember(this.checked);
            moveStorageToCurrent();
            log('Remember me:', this.checked ? 'ON' : 'OFF');
        });

        ['tidbokEmailInput', 'tidbokPasswordInput'].forEach(function (id) {
            document.getElementById(id).addEventListener('keydown', function (e) {
                if (e.key === 'Enter') { e.preventDefault(); onConnectClick(); }
            });
        });
    }

    // ---- Larm: dagar i Tidbok utan registrerad resa ----

    let alarmTimer = null;
    let alarmRun = 0;

    function scheduleAlarm() {
        clearTimeout(alarmTimer);
        alarmTimer = setTimeout(refreshAlarm, 600);
    }

    function alarmBox() {
        let box = document.getElementById('kjLarm');
        const head = document.querySelector('#mainApp .kj-page-head');
        if (!box && head) {
            box = document.createElement('div');
            box.id = 'kjLarm';
            box.setAttribute('role', 'alert');
            head.insertAdjacentElement('afterend', box);
            box.addEventListener('click', function (e) {
                const b = e.target.closest('button[data-larm]');
                if (!b) return;
                activeFilter = b.dataset.larm === 'connect' ? activeFilter : b.dataset.larm;
                document.getElementById('tidbokDateFrom').value = '';
                openAutoModal();
            });
        }
        return box;
    }

    function drawAlarm(box, tone, html) {
        const c = { red: ['#fef2f2', '#ef4444', '#7f1d1d'], amber: ['#fffbeb', '#f59e0b', '#78350f'], gray: ['#f9fafb', '#d1d5db', '#4b5563'], green: ['#ecfdf5', '#10b981', '#065f46'] }[tone];
        box.style.cssText = 'margin:16px 0;padding:14px 18px;border-radius:10px;font-size:14px;line-height:1.5;background:' + c[0] + ';border-left:5px solid ' + c[1] + ';color:' + c[2] + ';';
        box.innerHTML = html;
    }

    function alarmButton(target, text) {
        return '<button type="button" data-larm="' + target + '" style="margin-top:10px;margin-right:8px;padding:6px 14px;border-radius:8px;background:#fff;border:1px solid currentColor;font-weight:600;font-size:13px;cursor:pointer;">' + text + '</button>';
    }

    // Föreslaget fordon, övriga lediga och vilka som var upptagna av andra den dagen.
    async function vehicleAdvice(row) {
        const st = KJValidering.vehicleStatus(row.date);
        const template = row.kjMatch ? await getLastTripForProject(row.kjMatch) : null;
        const best = (await resolveVehicleForRow(row, '', template)).regnr;
        const others = st.free.filter(function (r) { return r !== best; });
        const busy = st.used.map(function (u) { return u.trips.map(KJValidering.describe).join(', '); });
        return (best ? '<b>Förslag: ' + escapeHtml(best) + '</b>' : '<b>Inget ledigt fordon</b>') +
            (others.length ? ' · Även lediga: ' + escapeHtml(others.join(', ')) : '') +
            (busy.length ? '<br><span style="opacity:0.8;">Upptagna: ' + escapeHtml(busy.join(' · ')) + '</span>' : '');
    }

    async function refreshAlarm() {
        const box = alarmBox();
        if (!box || !currentUser) return;
        const run = ++alarmRun;

        if (!authenticated || !tidbokUid) {
            drawAlarm(box, 'gray', '🔔 Anslut till Tidbok för att få larm om dagar utan registrerad resa.<br>' + alarmButton('connect', 'Anslut'));
            return;
        }
        try {
            const from = await journalStart();
            if (!from) return;
            // Dagens datum räknas inte: resan registreras ofta först på kvällen.
            const y = new Date();
            y.setDate(y.getDate() - 1);
            const rows = await buildAuditRows(from, KJValidering.day(y));
            const missing = rows.filter(function (r) { return rowStatus(r) === 'missing'; });
            const check = rows.filter(function (r) { return rowStatus(r) === 'check'; });

            if (!missing.length && !check.length) {
                if (run === alarmRun) drawAlarm(box, 'green', '✅ Alla dagar i din Tidbok har en registrerad resa.');
                return;
            }

            // En rad per dag; flera projekt samma dag behöver bara en resa.
            const days = new Map();
            missing.forEach(function (r) {
                if (!days.has(r.date)) days.set(r.date, []);
                days.get(r.date).push(r);
            });
            const dates = Array.from(days.keys()).sort().reverse();
            let html = '';
            if (dates.length) {
                html += '<div style="font-weight:700;font-size:15px;">🔔 ' + dates.length + (dates.length === 1 ? ' dag saknar' : ' dagar saknar') + ' registrerad resa</div>';
                for (const d of dates.slice(0, 5)) {
                    const list = days.get(d);
                    const row = list.find(function (r) { return r.kjMatch; }) || list[0];
                    html += '<div style="margin-top:8px;"><b>' + d + '</b> · ' + escapeHtml(list.map(function (r) { return r.tidbokProject.name; }).join(' + ')) +
                        (row.kjMatch ? '' : ' (projektet finns inte i Körjournal)') + '<br>' + await vehicleAdvice(row) + '</div>';
                }
                if (dates.length > 5) html += '<div style="margin-top:8px;">… och ' + (dates.length - 5) + ' dagar till</div>';
            }
            if (check.length) {
                html += '<div style="margin-top:' + (dates.length ? 12 : 0) + 'px;"><b>🔎 ' + check.length + ' att kontrollera</b> – resan är registrerad på ett annat projekt än i Tidbok: ' +
                    escapeHtml(check.slice(0, 5).map(function (r) { return r.date + ' ' + r.tidbokProject.name; }).join(', ')) + (check.length > 5 ? ' …' : '') + '</div>';
            }
            if (dates.length) html += alarmButton('missing', 'Registrera det som saknas');
            if (check.length) html += alarmButton('check', 'Kontrollera');
            if (run === alarmRun) drawAlarm(box, dates.length ? 'red' : 'amber', html);
        } catch (e) {
            err('Larm:', e);
            if (run === alarmRun) drawAlarm(box, 'gray', '🔔 Kunde inte kontrollera saknade resor: ' + escapeHtml(e.message));
        }
    }

    function openAutoModal() {
        document.getElementById('autoFillTidbokModal').style.display = 'block';
        document.body.style.overflow = 'hidden';

        const rememberCb = document.getElementById('tidbokRememberMe');
        if (rememberCb) rememberCb.checked = rememberEnabled();

        const emailInput = document.getElementById('tidbokEmailInput');
        if (!emailInput.value) {
            emailInput.value = getStored(SK_EMAIL) || (currentUser && currentUser.email) || '';
        }

        if (authenticated && tidbokUid) {
            showResultsPanel();
        } else if (tidbokAuth && tidbokAuth.currentUser) {
            tidbokUid = tidbokAuth.currentUser.uid;
            authenticated = true;
            showResultsPanel();
        }
    }

    async function onConnectClick() {
        const email = document.getElementById('tidbokEmailInput').value.trim();
        const pass = document.getElementById('tidbokPasswordInput').value;
        if (!email || !pass) {
            setConnectStatus('Ange både e-post och lösenord', '#ef4444');
            return;
        }
        attemptSignIn(email, pass);
    }

    async function attemptSignIn(email, password) {
        const btn = document.getElementById('tidbokConnectBtn');
        btn.disabled = true;
        const orig = btn.textContent;
        btn.textContent = 'Ansluter…';
        setConnectStatus('Loggar in på Tidbok…', '#6b7280');

        try {
            await signInToTidbok(email, password);
            setConnectStatus('✓ Ansluten!', '#10b981');
            document.getElementById('tidbokDisconnectBtn').classList.remove('hidden');
            showResultsPanel();
        } catch (e) {
            let msg = e.message || 'Inloggning misslyckades';
            if (e.code === 'auth/wrong-password' || e.code === 'auth/invalid-credential') msg = 'Fel lösenord.';
            else if (e.code === 'auth/user-not-found') msg = 'Ingen användare med den e-posten.';
            else if (e.code === 'auth/too-many-requests') msg = 'För många försök. Vänta en stund.';
            setConnectStatus('✗ ' + msg, '#ef4444');
        } finally {
            btn.disabled = false;
            btn.textContent = orig;
        }
    }

    function onDisconnectClick() {
        signOutFromTidbok();
        document.getElementById('tidbokDisconnectBtn').classList.add('hidden');
        document.getElementById('tidbokResultsSection').classList.add('hidden');
        document.getElementById('tidbokSetupSection').classList.remove('hidden');
        document.getElementById('tidbokPasswordInput').value = '';
        setConnectStatus('Frånkopplad.', '#6b7280');
    }

    function setConnectStatus(msg, color) {
        const el = document.getElementById('tidbokConnectStatus');
        el.textContent = msg;
        el.style.color = color || '#6b7280';
    }

    async function showResultsPanel() {
        document.getElementById('tidbokSetupSection').classList.add('hidden');
        document.getElementById('tidbokResultsSection').classList.remove('hidden');
        document.getElementById('tidbokDisconnectBtn').classList.remove('hidden');
        document.getElementById('tidbokUidLabel').textContent = 'Tidbok-ID: ' + tidbokUid.substring(0, 8) + '…';

        const today = new Date().toISOString().split('T')[0];
        const fromInput = document.getElementById('tidbokDateFrom');
        const toInput = document.getElementById('tidbokDateTo');
        // Tomt startdatum = hela historiken från körjournalens första resa.
        if (!toInput.value) toInput.value = today;

        const vSelect = document.getElementById('tidbokVehicleSelect');
        const vList = await ensureVehiclesLoaded();
        vSelect.innerHTML = '<option value="">Auto (från historik)</option>';
        vList.forEach(function (v) {
            const opt = document.createElement('option');
            opt.value = v.regnr;
            opt.textContent = v.regnr;
            vSelect.appendChild(opt);
        });

        await ensureProjectsLoaded();
        await ensureAddressesLoaded();

        analyze();
    }

    async function journalStart() {
        return (await ensureTripsLoaded()).map(t => t ? tripDay(t) : '').filter(Boolean).sort()[0] || '';
    }

    // Kopplar varje Tidbok-dag och projekt till körjournalens resor (alla användare).
    async function buildAuditRows(from, to) {
        const tidbokData = await fetchTidbokData(tidbokUid, from, to);
        await loadDismissed();
        const kjProjects = await ensureProjectsLoaded();
        const groups = new Map();
        tidbokData.records.forEach(function (rec) {
            const key = rec.date + '_' + (rec.projectId || 'none');
            if (!groups.has(key)) {
                groups.set(key, {
                    date: rec.date,
                    tidbokProject: rec.project,
                    company: rec.company,
                    notes: [],
                    kjMatch: null,
                    kjTrip: null,
                    coveringTrips: [],
                    dayTrips: [],
                    matchScore: 0
                });
            }
            if (rec.notes) groups.get(key).notes.push(rec.notes);
        });

        for (const group of groups.values()) {
            if (group.tidbokProject) {
                const m = findMatchingKorjournalProject(group.tidbokProject, kjProjects);
                if (m) {
                    group.kjMatch = m.project;
                    group.matchScore = m.score;
                }
            }

        }

        for (const group of groups.values()) {
            const sameDay = Array.from(groups.values()).filter(function (g) { return g.date === group.date && g.tidbokProject; });
            group.multiProject = !!group.tidbokProject && sameDay.length > 1;
            group.dayMatches = sameDay.map(function (g) { return g.kjMatch; }).filter(Boolean);

            // Revision mot ALLA användares resor den dagen, inte bara egna.
            group.dayTrips = await getTripsOnDay(group.date);
            const cover = findRowCover(group, group.dayTrips);
            group.coveringTrips = cover.trips;
            group.coveredByDay = cover.byDay;
            group.kjTrip = cover.trips[0] || null;
            group.dismissed = !!dismissed[dismissKey(group)];
        }
        return Array.from(groups.values());
    }

    async function analyze() {
        const container = document.getElementById('tidbokResultsContainer');
        container.innerHTML = '<div class="text-center py-6 text-gray-500"><div class="loading" style="border-top-color:#8b5cf6;display:inline-block;"></div> Analyserar Tidbok mot körjournal…</div>';

        try {
            let from = document.getElementById('tidbokDateFrom').value;
            if (!from) {
                // Hela historiken = från körjournalens första resa. Äldre Tidbok-poster har inget att jämföras med.
                from = await journalStart();
                document.getElementById('tidbokDateFrom').value = from;
            }
            const to = document.getElementById('tidbokDateTo').value;
            const userChoiceVehicle = document.getElementById('tidbokVehicleSelect').value;

            const groups = await buildAuditRows(from, to);

            analysisRows = await Promise.all(
                groups.map(async function (group) {
                    if (group.kjTrip) return group; // täckt, behöver inget förslag
                    const defaults = await buildRowDefaults(group, userChoiceVehicle);
                    return Object.assign({}, group, {
                        edit: {
                            vehicle: defaults.vehicle,
                            vehicleReason: defaults.vehicleReason,
                            reslangd: defaults.reslangd,
                            startAddr: defaults.startAddr,
                            syfteAddr: defaults.syfteAddr,
                            slutAddr: defaults.slutAddr,
                            syfteText: defaults.syfteText,
                            template: defaults.template
                        }
                    });
                })
            );

            analysisRows.sort(function (a, b) {
                if (!!a.kjTrip !== !!b.kjTrip) return a.kjTrip ? 1 : -1;
                return new Date(b.date) - new Date(a.date);
            });

            renderAnalysisTable();
        } catch (e) {
            err('Analyze:', e);
            container.innerHTML = '<div class="text-center py-6 text-red-500"><p>Fel vid analys: ' + escapeHtml(e.message) + '</p></div>';
        }
    }

    async function resetAllRows() {
        const userChoiceVehicle = document.getElementById('tidbokVehicleSelect').value;
        for (const row of analysisRows) {
            if (row.kjTrip) continue;
            const defaults = await buildRowDefaults(row, userChoiceVehicle);
            row.edit.vehicle = defaults.vehicle;
            row.edit.vehicleReason = defaults.vehicleReason;
            row.edit.reslangd = defaults.reslangd;
            row.edit.startAddr = defaults.startAddr;
            row.edit.syfteAddr = defaults.syfteAddr;
            row.edit.slutAddr = defaults.slutAddr;
            row.edit.syfteText = defaults.syfteText;
            row.edit.template = defaults.template;
        }
        renderAnalysisTable();
        log('Alla rader återställda från historik');
    }

    async function resetSingleRow(idx) {
        const row = analysisRows[idx];
        if (!row || row.kjTrip) return;
        const userChoiceVehicle = document.getElementById('tidbokVehicleSelect').value;
        const defaults = await buildRowDefaults(row, userChoiceVehicle);
        row.edit.vehicle = defaults.vehicle;
        row.edit.vehicleReason = defaults.vehicleReason;
        row.edit.reslangd = defaults.reslangd;
        row.edit.startAddr = defaults.startAddr;
        row.edit.syfteAddr = defaults.syfteAddr;
        row.edit.slutAddr = defaults.slutAddr;
        row.edit.syfteText = defaults.syfteText;
        row.edit.template = defaults.template;
        renderAnalysisTable();
    }

    function renderAnalysisTable() {
        const container = document.getElementById('tidbokResultsContainer');
        const summary = document.getElementById('tidbokSummary');

        if (!analysisRows.length) {
            container.innerHTML = '<div class="text-center py-8 text-gray-500"><p class="text-lg">Inga Tidbok-poster i vald period.</p></div>';
            summary.classList.add('hidden');
            updateGenerateBtn();
            return;
        }

        summary.classList.remove('hidden');

        const addressesOptions = cachedAddresses.map(function (a) {
            return '<option value="' + escapeHtml(a.full) + '">' + escapeHtml(a.full) + '</option>';
        }).join('');

        const vehiclesOptions = cachedVehicles.map(function (v) {
            return '<option value="' + escapeHtml(v.regnr) + '">' + escapeHtml(v.regnr) + '</option>';
        }).join('');

        const purposeOptions = [
            'Mätkonsultuppdrag',
            'Mätkonsultuppdrag och tankning',
            'Projektbesök',
            'Möte',
            'Kundbesök',
            'Leverans',
            'Inköp',
            'Service',
            'Annat'
        ].map(function (p) {
            return '<option value="' + p + '">' + p + '</option>';
        }).join('');

        let html = '<div class="overflow-x-auto border rounded-lg"><table class="min-w-full text-xs">';
        html += '<thead class="bg-gray-100"><tr>';
        html += '<th class="px-2 py-2 w-8"></th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Datum</th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Tidbok-projekt</th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Fordon</th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Start</th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Syfte</th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Slut</th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Km</th>';
        html += '<th class="px-2 py-2 text-left font-medium text-gray-600 uppercase">Anteckning</th>';
        html += '<th class="px-2 py-2 w-16"></th>';
        html += '</tr></thead><tbody>';

        analysisRows.forEach(function (row, idx) {
            const dateStr = new Date(row.date + 'T12:00:00').toLocaleDateString('sv-SE');
            const projName = row.tidbokProject ? row.tidbokProject.name : '(utan projekt)';
            const companyName = row.company ? row.company.name : '';
            const isRegistered = !!row.kjTrip;

            if (isRegistered) {
                const mine = isMyTrip(row.kjTrip);
                const details = row.coveringTrips.map(function (t) {
                    return (isMyTrip(t) ? 'du' : tripUserLabel(t)) + ': ' + (t.bil || '?') + ' · ' + (t.reslangd || 0) + ' km · ' + tripProjectLabel(t);
                }).join(' | ');
                html += '<tr class="border-b bg-green-50/40" data-row-idx="' + idx + '">';
                html += '<td class="px-2 py-2 text-center"><span class="text-green-600">' + (mine ? '✅' : '👥') + '</span></td>';
                html += '<td class="px-2 py-2 text-gray-700 whitespace-nowrap">' + dateStr + '</td>';
                html += '<td class="px-2 py-2"><div class="text-gray-800 font-medium">' + escapeHtml(projName) + '</div>' + (companyName ? '<div class="text-gray-400">' + escapeHtml(companyName) + '</div>' : '') + '</td>';
                html += '<td colspan="7" class="px-2 py-2 ' + (mine ? 'text-green-700' : 'text-purple-700') + '">' + (row.coveredByDay ? 'Täckt av dagens resa (flera projekt i Tidbok)' : mine ? 'Redan registrerad' : 'Registrerad av annan användare') + ' – ' + escapeHtml(details) + '</td>';
                html += '</tr>';
                return;
            }

            const canEdit = !!row.kjMatch;

            if (!canEdit) {
                html += '<tr class="border-b bg-red-50/40" data-row-idx="' + idx + '">';
                html += '<td class="px-2 py-2 text-center">';
                html += '<input type="checkbox" class="row-checkbox" data-idx="' + idx + '" disabled style="width:18px;height:18px;">';
                html += '</td>';
                html += '<td class="px-2 py-2 text-gray-700 whitespace-nowrap">' + dateStr + '</td>';
                html += '<td class="px-2 py-2"><div class="text-gray-800 font-medium">' + escapeHtml(projName) + '</div>' + (companyName ? '<div class="text-gray-400">' + escapeHtml(companyName) + '</div>' : '') + '</td>';
                html += '<td colspan="7" class="px-2 py-2 ' + (row.tidbokProject ? 'text-red-600' : 'text-gray-500') + '">' + unmatchedText(row) + (row.tidbokProject ? ' ' + dismissButton(row, idx) : '') + '</td>';
                html += '</tr>';
                return;
            }

            const edit = row.edit;
            const matchBadgeColor = row.matchScore >= 0.9 ? 'text-green-600' : 'text-amber-600';

            html += '<tr class="border-b hover:bg-gray-50" data-row-idx="' + idx + '">';

            html += '<td class="px-2 py-2 text-center">';
            html += '<input type="checkbox" class="row-checkbox" data-idx="' + idx + '"' + (row.selected ? ' checked' : '') + ' style="width:18px;height:18px;cursor:pointer;">';
            html += '</td>';

            html += '<td class="px-2 py-2 text-gray-700 whitespace-nowrap">' + dateStr + '</td>';

            html += '<td class="px-2 py-2 min-w-[180px]">';
            html += '<div class="text-gray-800 font-medium">' + escapeHtml(projName) + '</div>';
            if (companyName) html += '<div class="text-gray-400">' + escapeHtml(companyName) + '</div>';
            html += '<div class="' + matchBadgeColor + '">→ ' + escapeHtml(row.kjMatch.code) + ' - ' + escapeHtml(row.kjMatch.name) + ' (' + Math.round(row.matchScore * 100) + '%)</div>';
            html += describeMissing(row);
            html += '</td>';

            html += '<td class="px-2 py-2 min-w-[100px]">';
            html += '<select class="row-vehicle input-enhanced" data-idx="' + idx + '" style="padding:4px 6px;font-size:12px;width:100%;">';
            html += '<option value="">—</option>';
            if (edit.vehicle && !cachedVehicles.some(function (v) { return v.regnr === edit.vehicle; })) {
                html += '<option value="' + escapeHtml(edit.vehicle) + '" selected>' + escapeHtml(edit.vehicle) + '</option>';
            }
            cachedVehicles.forEach(function (v) {
                const sel = v.regnr === edit.vehicle ? 'selected' : '';
                html += '<option value="' + escapeHtml(v.regnr) + '" ' + sel + '>' + escapeHtml(v.regnr) + '</option>';
            });
            html += '</select>';
            html += '<div class="row-vehicle-reason text-xs text-gray-400 mt-0.5" title="' + escapeHtml(edit.vehicleReason) + '">' + escapeHtml(edit.vehicleReason) + '</div>';
            html += '</td>';

            html += '<td class="px-2 py-2 min-w-[180px]">';
            html += '<select class="row-start input-enhanced" data-idx="' + idx + '" style="padding:4px 6px;font-size:12px;width:100%;">';
            html += '<option value="">—</option>';
            if (edit.startAddr && !cachedAddresses.some(function (a) { return a.full === edit.startAddr; })) {
                html += '<option value="' + escapeHtml(edit.startAddr) + '" selected>' + escapeHtml(edit.startAddr) + '</option>';
            }
            cachedAddresses.forEach(function (a) {
                const sel = a.full === edit.startAddr ? 'selected' : '';
                html += '<option value="' + escapeHtml(a.full) + '" ' + sel + '>' + escapeHtml(a.full) + '</option>';
            });
            html += '</select>';
            html += '</td>';

            html += '<td class="px-2 py-2 min-w-[180px]">';
            html += '<select class="row-syfte input-enhanced" data-idx="' + idx + '" style="padding:4px 6px;font-size:12px;width:100%;">';
            html += '<option value="">—</option>';
            if (edit.syfteAddr && !cachedAddresses.some(function (a) { return a.full === edit.syfteAddr; })) {
                html += '<option value="' + escapeHtml(edit.syfteAddr) + '" selected>' + escapeHtml(edit.syfteAddr) + '</option>';
            }
            cachedAddresses.forEach(function (a) {
                const sel = a.full === edit.syfteAddr ? 'selected' : '';
                html += '<option value="' + escapeHtml(a.full) + '" ' + sel + '>' + escapeHtml(a.full) + '</option>';
            });
            html += '</select>';
            html += '</td>';

            html += '<td class="px-2 py-2 min-w-[180px]">';
            html += '<select class="row-slut input-enhanced" data-idx="' + idx + '" style="padding:4px 6px;font-size:12px;width:100%;">';
            html += '<option value="">—</option>';
            if (edit.slutAddr && !cachedAddresses.some(function (a) { return a.full === edit.slutAddr; })) {
                html += '<option value="' + escapeHtml(edit.slutAddr) + '" selected>' + escapeHtml(edit.slutAddr) + '</option>';
            }
            cachedAddresses.forEach(function (a) {
                const sel = a.full === edit.slutAddr ? 'selected' : '';
                html += '<option value="' + escapeHtml(a.full) + '" ' + sel + '>' + escapeHtml(a.full) + '</option>';
            });
            html += '</select>';
            html += '</td>';

            html += '<td class="px-2 py-2 min-w-[80px]">';
            html += '<input type="number" class="row-reslangd input-enhanced" data-idx="' + idx + '" value="' + edit.reslangd + '" min="1" style="padding:4px 6px;font-size:12px;width:100%;">';
            html += '</td>';

            html += '<td class="px-2 py-2 min-w-[150px]">';
            html += '<select class="row-syftetext input-enhanced" data-idx="' + idx + '" style="padding:4px 6px;font-size:12px;width:100%;">';
            if (!['Mätkonsultuppdrag','Mätkonsultuppdrag och tankning','Projektbesök','Möte','Kundbesök','Leverans','Inköp','Service','Annat'].includes(edit.syfteText)) {
                html += '<option value="' + escapeHtml(edit.syfteText) + '" selected>' + escapeHtml(edit.syfteText) + '</option>';
            }
            ['Mätkonsultuppdrag','Mätkonsultuppdrag och tankning','Projektbesök','Möte','Kundbesök','Leverans','Inköp','Service','Annat'].forEach(function (p) {
                const sel = p === edit.syfteText ? 'selected' : '';
                html += '<option value="' + p + '" ' + sel + '>' + p + '</option>';
            });
            html += '</select>';
            html += '</td>';

            html += '<td class="px-2 py-2 text-center">';
            html += dismissButton(row, idx);
            html += '<button type="button" class="row-reset text-xs px-2 py-1 rounded bg-amber-400 hover:bg-amber-500 text-white font-medium" data-idx="' + idx + '" title="Återställ från historik">↻</button>';
            html += '</td>';

            html += '</tr>';
        });

        html += '</tbody></table><div id="tidbokFilterEmpty" class="text-center py-6 text-gray-500" style="display:none;">Inga rader i den här fliken.</div></div>';
        container.innerHTML = html;
        container.querySelectorAll('.row-checkbox:checked').forEach(function (cb) { updateRowVisual(cb.closest('tr'), true); });

        container.querySelectorAll('.row-checkbox').forEach(function (cb) {
            cb.addEventListener('change', function () {
                updateRowVisual(cb.closest('tr'), cb.checked);
                updateGenerateBtn();
            });
        });

        container.querySelectorAll('.row-vehicle').forEach(function (el) {
            el.addEventListener('change', function () {
                const row = analysisRows[parseInt(this.dataset.idx, 10)];
                const busy = othersUsingVehicle(row.dayTrips, this.value);
                row.edit.vehicle = this.value;
                row.edit.vehicleReason = busy.length
                    ? '⚠️ användes av ' + describeUse(busy) + ' denna dag'
                    : 'vald manuellt';
                const reasonEl = this.parentElement.querySelector('.row-vehicle-reason');
                reasonEl.textContent = reasonEl.title = row.edit.vehicleReason;
            });
        });

        container.querySelectorAll('.row-start').forEach(function (el) {
            el.addEventListener('change', function () {
                analysisRows[parseInt(this.dataset.idx, 10)].edit.startAddr = this.value;
            });
        });

        container.querySelectorAll('.row-syfte').forEach(function (el) {
            el.addEventListener('change', function () {
                analysisRows[parseInt(this.dataset.idx, 10)].edit.syfteAddr = this.value;
            });
        });

        container.querySelectorAll('.row-slut').forEach(function (el) {
            el.addEventListener('change', function () {
                analysisRows[parseInt(this.dataset.idx, 10)].edit.slutAddr = this.value;
            });
        });

        container.querySelectorAll('.row-reslangd').forEach(function (el) {
            el.addEventListener('input', function () {
                const v = parseInt(this.value, 10) || 0;
                analysisRows[parseInt(this.dataset.idx, 10)].edit.reslangd = v;
            });
        });

        container.querySelectorAll('.row-syftetext').forEach(function (el) {
            el.addEventListener('change', function () {
                analysisRows[parseInt(this.dataset.idx, 10)].edit.syfteText = this.value;
            });
        });

        container.querySelectorAll('.row-dismiss').forEach(function (btn) {
            btn.addEventListener('click', function () {
                const row = analysisRows[parseInt(this.dataset.idx, 10)];
                setDismissed(row, !row.dismissed);
            });
        });

        container.querySelectorAll('.row-reset').forEach(function (btn) {
            btn.addEventListener('click', function () {
                resetSingleRow(parseInt(this.dataset.idx, 10));
            });
        });

        updateGenerateBtn();
        applyFilter(activeFilter || (analysisRows.some(function (r) { return rowStatus(r) === 'missing'; }) ? 'missing' : 'all'));
    }

    function updateRowVisual(tr, checked) {
        if (!tr) return;
        tr.style.background = checked ? '#eff6ff' : '';
    }

    function updateGenerateBtn() {
        const checkboxes = Array.from(document.querySelectorAll('.row-checkbox:not(:disabled)'));
        checkboxes.forEach(function (cb) { analysisRows[parseInt(cb.dataset.idx, 10)].selected = cb.checked; });
        const selected = checkboxes.filter(function (cb) { return cb.checked; }).length;

        const btn = document.getElementById('tidbokGenerateBtn');
        btn.disabled = selected === 0;
        btn.textContent = selected > 0 ? '✅ Generera ' + selected + ' resa(-or)' : '✅ Generera valda';

        updateTabs();

        const status = document.getElementById('tidbokGenStatus');
        if (status) {
            status.textContent = selected > 0
                ? selected + ' resa(-or) markerade för generering'
                : 'Markera raderna du vill generera';
        }
    }

    async function generateSelected() {
        const selectedIdx = Array.from(document.querySelectorAll('.row-checkbox:checked'))
            .map(function (cb) { return parseInt(cb.dataset.idx, 10); });

        if (!selectedIdx.length) return;

        const btn = document.getElementById('tidbokGenerateBtn');
        btn.disabled = true;
        btn.textContent = 'Genererar…';

        const invalid = [];
        selectedIdx.forEach(function (idx) {
            const row = analysisRows[idx];
            if (!row || row.kjTrip) return;
            if (!row.edit.vehicle) invalid.push(row.date + ' (inget fordon)');
            if (!row.edit.reslangd || row.edit.reslangd <= 0) invalid.push(row.date + ' (ogiltig reslängd)');
            if (!row.edit.startAddr) invalid.push(row.date + ' (ingen startadress)');
            if (!row.edit.syfteAddr) invalid.push(row.date + ' (ingen syfteadress)');
            if (!row.edit.slutAddr) invalid.push(row.date + ' (ingen slutadress)');
        });

        if (invalid.length) {
            showReslangdAlert('⚠️ Fyll i alla obligatoriska fält:\n' + invalid.join('\n'), 'error');
            btn.disabled = false;
            updateGenerateBtn();
            return;
        }

        // Fordon som någon annan redan har registrerat samma dag
        const conflicts = [];
        for (const idx of selectedIdx) {
            const row = analysisRows[idx];
            const busy = othersUsingVehicle(await getTripsOnDay(row.date), row.edit.vehicle);
            if (busy.length) conflicts.push(row.date + ': ' + busy.map(KJValidering.describe).join(', '));
        }
        if (conflicts.length && !confirm('⚠️ Fordonet användes redan av någon annan:\n\n' + conflicts.join('\n') + '\n\nVill du skapa resorna ändå?')) {
            btn.disabled = false;
            updateGenerateBtn();
            return;
        }

        log('Genererar', selectedIdx.length, 'resor');

        let created = 0;
        const failed = [];
        const skipped = [];
        const createdKeys = new Set();
        const uid = currentUser ? currentUser.uid : null;
        const email = currentUser ? currentUser.email : 'system';

        const rowsToGen = selectedIdx
            .map(function (i) { return { idx: i, row: analysisRows[i] }; })
            .filter(function (x) { return x.row && !x.row.kjTrip; })
            .sort(function (a, b) { return new Date(a.row.date) - new Date(b.row.date); });

        const vehicleLastKm = {};

        for (const item of rowsToGen) {
            const row = item.row;
            const vehicleReg = row.edit.vehicle;

            // Kontrollera igen: någon kan ha registrerat resan sedan analysen gjordes.
            // Flera projekt samma dag = en resa räcker.
            const createdKey = row.multiProject ? row.date : row.date + '|' + row.kjMatch.code;
            const nowCovered = findRowCover(row, await getTripsOnDay(row.date));
            if (createdKeys.has(createdKey) || nowCovered.trips.length) {
                skipped.push(row.date + ' ' + row.kjMatch.name);
                continue;
            }

            if (vehicleLastKm[vehicleReg] === undefined) {
                vehicleLastKm[vehicleReg] = await getLastKmForVehicle(vehicleReg);
            }

            const kmStart = vehicleLastKm[vehicleReg];
            const kmStop = kmStart + row.edit.reslangd;
            vehicleLastKm[vehicleReg] = kmStop;

            const tripData = {
                datum: new Date(row.date + 'T12:00:00').toISOString(),
                km_start: kmStart,
                km_stop: kmStop,
                reslangd: row.edit.reslangd,
                start_adress: row.edit.startAddr,
                syfte_adress: row.edit.syfteAddr,
                slut_adress: row.edit.slutAddr,
                syfte_text: row.edit.syfteText,
                projekt: row.kjMatch.code,
                projektNamn: row.kjMatch.name,
                bil: vehicleReg,
                created_by: email,
                created_at: new Date().toISOString(),
                created_by_uid: uid
            };

            try {
                await database.ref('trips').push(tripData);
                created++;
                createdKeys.add(createdKey);
                log('  ✓ ' + row.date + ' [' + vehicleReg + ']: ' + kmStart + '→' + kmStop + ' (' + row.edit.reslangd + ' km)');
            } catch (e) {
                err('Fel vid skapande:', e);
                failed.push(row.date + ' (' + e.message + ')');
            }
        }

        const vehiclesToUpdate = Object.keys(vehicleLastKm);
        for (const vReg of vehiclesToUpdate) {
            try {
                const vList = await ensureVehiclesLoaded();
                const v = vList.find(function (x) { return x.regnr === vReg; });
                if (v) {
                    await database.ref('vehicles/' + v.id).update({
                        last_km: vehicleLastKm[vReg],
                        updated_at: new Date().toISOString(),
                        updated_by: email
                    });
                }
            } catch (e) { warn('last_km update ' + vReg + ':', e.message); }
        }

        if (created > 0 && typeof reconcileVehicleTrips === 'function') {
            for (const vReg of vehiclesToUpdate) {
                try { await reconcileVehicleTrips(vReg); } catch (e) { }
            }
        }

        if (typeof loadTrips === 'function') loadTrips();
        if (typeof loadVehicles === 'function') loadVehicles();

        const skippedText = skipped.length
            ? '\nℹ️ ' + skipped.length + ' hoppades över (redan täckta):\n' + skipped.join('\n')
            : '';

        if (failed.length === 0) {
            showReslangdAlert('✅ ' + created + ' resa(-or) skapade' + skippedText, 'success');
            closeModal('autoFillTidbokModal');
        } else if (created > 0) {
            showReslangdAlert('⚠️ ' + created + ' skapade, ' + failed.length + ' misslyckades:\n' + failed.join('\n') + skippedText, 'error');
            btn.disabled = false;
            updateGenerateBtn();
        } else {
            showReslangdAlert('❌ Inga resor skapades:\n' + failed.join('\n') + skippedText, 'error');
            btn.disabled = false;
            updateGenerateBtn();
        }
    }

    function escapeHtml(s) {
        return String(s || '').replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function showReslangdAlert(message, type) {
        const el = document.createElement('div');
        el.className = 'alert alert-' + (type === 'error' ? 'error' : 'success');
        el.style.cssText = 'position: fixed; top: 20px; right: 20px; z-index: 10000; max-width: 520px; box-shadow: 0 10px 25px rgba(0,0,0,0.15); white-space: pre-line; line-height: 1.5;';
        el.textContent = message;
        document.body.appendChild(el);
        setTimeout(function () {
            el.style.transition = 'opacity 0.3s';
            el.style.opacity = '0';
            setTimeout(function () { el.remove(); }, 300);
        }, 6000);
    }

    document.addEventListener('kj:trips', scheduleAlarm);

    function init() {
        log('Initierar…');
        if (!initTidbokFirebase()) { warn('Avbryter'); return; }
        if (typeof auth === 'undefined') return setTimeout(init, 1000);

        auth.onAuthStateChanged(function (user) {
            dismissed = {};
            dismissedLoaded = false;
            if (!user) return;
            log('Användare:', user.email);

            setTimeout(function () {
                insertButton();
                insertModal();
                scheduleAlarm();

                // Sessionen återställs automatiskt av Firebase (se initTidbokFirebase).
            }, 800);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { setTimeout(init, 300); });
    } else {
        setTimeout(init, 500);
    }

    window.ReslangdAutomatik = {
        open: openAutoModal,
        refreshAlarm: refreshAlarm,
        getUid: function () { return tidbokUid; },
        isAuthenticated: function () { return authenticated; },
        signOut: signOutFromTidbok,
        getAnalysis: function () { return analysisRows; },
        isRememberEnabled: function () { return rememberEnabled(); },
        clearCache: function () {
            removeStored(SK_EMAIL);
            removeStored(SK_PASS);
            removeStored(SK_UID);
            signOutFromTidbok();
            log('Cache rensad manuellt');
        },
        debug: async function () {
            const p = await ensureProjectsLoaded();
            const t = await ensureTripsLoaded();
            const v = await ensureVehiclesLoaded();
            const a = await ensureAddressesLoaded();
            const r = {
                tidbok: { uid: tidbokUid, auth: authenticated },
                counts: { projects: p.length, trips: t.length, vehicles: v.length, addresses: a.length },
                remember: rememberEnabled(),
                storage: {
                    email: !!getStored(SK_EMAIL),
                    pass: !!getStored(SK_PASS),
                    uid: !!getStored(SK_UID)
                },
                analysisRows: analysisRows.length,
                currentUser: currentUser ? { uid: currentUser.uid, email: currentUser.email } : null
            };
            console.log(r);
            return r;
        }
    };

    log('Modul laddad. Väntar på auth…');
})();