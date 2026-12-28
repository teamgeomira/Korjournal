// validering.js
// Kontroller mot dubbletter: samma fordon, dag och projekt ska inte registreras två gånger.
// Används av "Registrera resa", "Redigera resa", "Registrera vecka" och "Ange Reslängd automatik".
(function () {
    'use strict';

    // Jämförelsenyckel: "RFU-084", " rfu 084." och "RFU084" räknas som samma sak.
    function key(value) {
        const raw = String(value == null ? '' : value).trim().toLowerCase();
        return raw.normalize('NFD').replace(/[^a-z0-9]/g, '') || raw;
    }

    // Registreringsnummer: versaler, inga punkter eller andra skiljetecken än bindestreck och mellanslag.
    function cleanReg(value) {
        return String(value || '').toUpperCase().replace(/[^A-ZÅÄÖ0-9 -]/g, '').replace(/\s+/g, ' ').replace(/^[ -]+|[ -]+$/g, '');
    }

    // Lokalt datum ÅÅÅÅ-MM-DD
    function day(value) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return value;
        const d = new Date(value);
        if (!value || isNaN(d)) return '';
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function allTrips() { return typeof trips !== 'undefined' && Array.isArray(trips) ? trips : []; }

    function isMine(t) {
        if (typeof currentUser === 'undefined' || !currentUser) return false;
        if (t.created_by_uid) return t.created_by_uid === currentUser.uid;
        return key(t.created_by) === key(currentUser.email);
    }

    function who(t) { return isMine(t) ? 'du' : String(t.created_by || 'okänd').split('@')[0]; }

    function projectLabel(code) {
        if (!code) return 'utan projekt';
        const list = typeof projects !== 'undefined' && Array.isArray(projects) ? projects : [];
        const p = list.find(x => x.code === code);
        return p && key(p.name) !== key(code) ? code + ' - ' + p.name : code;
    }

    function describe(t) {
        return t.bil + ' → ' + (t.projekt ? projectLabel(t.projekt) : (t.syfte_adress || 'utan projekt')) + ' (' + who(t) + ', ' + (t.reslangd || 0) + ' km)';
    }

    function sameTarget(a, b) {
        if (a.projekt && b.projekt) return key(a.projekt) === key(b.projekt);
        return !!a.syfte_adress && key(a.syfte_adress) === key(b.syfte_adress);
    }

    // c = { datum, bil, projekt, syfte_adress, reslangd }
    // block = säker dubblett, warnings = kräver bekräftelse, info = visas bara
    function evaluate(c, excludeId) {
        const res = { block: [], warnings: [], info: [], dayTrips: [] };
        const d = day(c.datum);
        if (!d) return res;
        res.dayTrips = allTrips().filter(t => t && t.id !== excludeId && day(t.datum) === d);

        res.dayTrips.forEach(t => {
            const sameVehicle = !!c.bil && key(t.bil) === key(c.bil);
            const same = sameTarget(t, c);
            if (sameVehicle && same) {
                const identical = c.reslangd > 0 && Math.abs((t.reslangd || 0) - c.reslangd) < 5;
                (identical ? res.block : res.warnings).push('Fordonet har redan en resa till samma mål denna dag: ' + describe(t));
            } else if (sameVehicle && !isMine(t)) {
                res.warnings.push('Fordonet användes av en annan användare denna dag: ' + describe(t));
            } else if (sameVehicle) {
                res.info.push('Fordonet har redan en annan resa denna dag: ' + describe(t));
            } else if (same) {
                res.warnings.push('Projektet är redan registrerat denna dag med ett annat fordon: ' + describe(t));
            }
        });
        return res;
    }

    // Returnerar true om resan får sparas.
    function confirmTrip(c, excludeId) {
        const r = evaluate(c, excludeId);
        if (r.block.length) {
            alert('⛔ Dubblett – resan sparas inte\n\n' + r.block.join('\n') +
                '\n\nOm det verkligen är två olika resor: stäng av "Förhindra dubbla registreringar" och spara igen.');
            return false;
        }
        if (r.warnings.length) {
            return confirm('⚠️ Kontrollera innan du sparar\n\n' + r.warnings.join('\n') + '\n\nVill du spara ändå?');
        }
        return true;
    }

    // Fordon som används en viss dag, och lediga fordon som var i bruk kring den tiden (±60 dagar).
    function vehicleStatus(date) {
        const d = day(date);
        const list = typeof vehicles !== 'undefined' && Array.isArray(vehicles) ? vehicles : [];
        const time = new Date(d + 'T12:00:00').getTime();
        const used = [];
        const free = [];
        list.forEach(v => {
            const vt = allTrips().filter(t => t && key(t.bil) === key(v.regnr));
            const today = vt.filter(t => day(t.datum) === d);
            if (today.length) used.push({ regnr: v.regnr, trips: today });
            else if (vt.some(t => Math.abs(new Date(t.datum).getTime() - time) <= 60 * 864e5)) free.push(v.regnr);
        });
        return { used: used, free: free };
    }

    // ---- Statusruta under formuläret "Registrera resa" ----

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function val(id) { const el = document.getElementById(id); return el ? el.value : ''; }

    function refreshPanel() {
        const panel = document.getElementById('kjValideringPanel');
        if (!panel) return;
        const date = val('datum');
        if (!date) { panel.style.display = 'none'; return; }

        const kmMode = typeof inputMode !== 'undefined' && inputMode === 'reslangd';
        const km = kmMode ? parseInt(val('reslangd_input'), 10) : parseInt(val('km_stop'), 10) - parseInt(val('km_start'), 10);
        const r = evaluate({ datum: date, bil: val('bil'), projekt: val('projekt'), syfte_adress: val('syfte_adress'), reslangd: km || 0 });
        const st = vehicleStatus(date);

        const line = (icon, color, text) => '<div style="color:' + color + ';margin-top:4px;">' + icon + ' ' + esc(text) + '</div>';
        let html = '<div style="font-weight:600;">Fordon ' + esc(date) + '</div>';
        html += line('✅', '#065f46', 'Lediga: ' + (st.free.join(', ') || 'inga'));
        if (st.used.length) html += line('🚗', '#4b5563', 'Använda: ' + st.used.map(u => u.trips.map(describe).join(', ')).join(' · '));
        r.block.forEach(m => { html += line('⛔', '#991b1b', m); });
        r.warnings.forEach(m => { html += line('⚠️', '#92400e', m); });
        r.info.forEach(m => { html += line('ℹ️', '#1e40af', m); });

        const bad = r.block.length ? ['#fee2e2', '#ef4444'] : r.warnings.length ? ['#fef3c7', '#f59e0b'] : ['#f9fafb', '#d1d5db'];
        panel.style.cssText = 'display:block;font-size:13px;padding:12px 16px;border-radius:8px;margin-bottom:24px;background:' + bad[0] + ';border-left:4px solid ' + bad[1] + ';';
        panel.innerHTML = html;
    }

    function initPanel() {
        const form = document.getElementById('tripForm');
        const submit = form && form.querySelector('button[type="submit"]');
        if (!submit) return;
        const panel = document.createElement('div');
        panel.id = 'kjValideringPanel';
        panel.setAttribute('role', 'status');
        panel.style.display = 'none';
        form.insertBefore(panel, submit.parentElement);
        form.addEventListener('input', refreshPanel);
        form.addEventListener('change', refreshPanel);
        form.addEventListener('reset', () => setTimeout(refreshPanel, 50));
        document.addEventListener('kj:trips', refreshPanel);
        refreshPanel();
    }

    window.KJValidering = { key: key, cleanReg: cleanReg, day: day, evaluate: evaluate, confirmTrip: confirmTrip, vehicleStatus: vehicleStatus, describe: describe, projectLabel: projectLabel, refreshPanel: refreshPanel };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initPanel);
    else initPanel();
})();
