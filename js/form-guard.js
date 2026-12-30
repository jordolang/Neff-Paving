/*
 * Spam guard for the site's forms (contact, estimate, careers, delete-my-data).
 *
 * Adds two things to every <form data-spam-guard>, which /api/send-form checks:
 *   - "website": a honeypot field that people never see, but form-filling bots do and fill in;
 *   - "_t": how long the page was open before Send was pressed. Nobody fills a form in under
 *     three seconds, and a bot that posts straight to the API never runs this script at all.
 *
 * Load this before the page's own submit handler. It listens on the document in the capture
 * phase, so "_t" is set before that handler reads the form.
 */
(function () {
    var loadedAt = Date.now();

    function addField(form, name, type) {
        var input = form.querySelector('input[name="' + name + '"]');
        if (input) return input;
        input = document.createElement("input");
        input.type = type;
        input.name = name;
        form.appendChild(input);
        return input;
    }

    function guard(form) {
        if (form.dataset.spamGuardReady) return;
        form.dataset.spamGuardReady = "1";

        // Off-screen rather than display:none, which some bots know to skip.
        var trap = document.createElement("div");
        trap.setAttribute("aria-hidden", "true");
        trap.style.cssText = "position:absolute;left:-10000px;top:auto;width:1px;height:1px;overflow:hidden;";
        var label = document.createElement("label");
        label.textContent = "Website (leave this empty)";
        var honeypot = document.createElement("input");
        honeypot.type = "text";
        honeypot.name = "website";
        honeypot.tabIndex = -1;
        honeypot.autocomplete = "off";
        label.appendChild(honeypot);
        trap.appendChild(label);
        form.appendChild(trap);

        addField(form, "_t", "hidden");
    }

    function guardAll() {
        var forms = document.querySelectorAll("form[data-spam-guard]");
        for (var i = 0; i < forms.length; i++) guard(forms[i]);
    }

    document.addEventListener("submit", function (e) {
        var form = e.target;
        if (!form || !form.matches || !form.matches("form[data-spam-guard]")) return;
        guard(form);
        form.querySelector('input[name="_t"]').value = String(Date.now() - loadedAt);
    }, true);

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", guardAll);
    } else {
        guardAll();
    }
})();
