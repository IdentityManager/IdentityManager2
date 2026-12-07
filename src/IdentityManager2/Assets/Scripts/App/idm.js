/* global bootstrap */
(function ($, window, document) {
    "use strict";

    const pageSize = 10;
    const content = $("#idm-content");
    const navigation = $("#idm-navigation");
    let model = {};
    let api = null;
    let apiPromise = null;
    let viewSequence = 0;
    let refreshRequest = null;
    let policyError = null;
    let htmlPolicy = null;

    const riskyHtml = /<\s*\/?\s*(script|iframe|object|embed|link|meta|base)\b|\son[a-z0-9_-]*\s*=|\s(?:href|src|xlink:href)\s*=\s*["']?\s*(?:javascript|data):/i;

    if (window.trustedTypes && typeof window.trustedTypes.createPolicy === "function") {
        try {
            htmlPolicy = window.trustedTypes.createPolicy("TTSecPolicy", {
                createHTML: function (value) {
                    if (typeof value !== "string") {
                        throw new TypeError("IdentityManager HTML policy requires a string.");
                    }
                    if (riskyHtml.test(value)) {
                        throw new TypeError("IdentityManager HTML policy rejected unsafe markup.");
                    }
                    return value;
                }
            });
        } catch (error) {
            policyError = error instanceof Error ? error : new Error(String(error));
        }
    }

    const modelElement = document.getElementById("model");
    if (modelElement) {
        try {
            model = JSON.parse(modelElement.textContent.trim());
        } catch {
            model = {};
        }
    }

    model.PathBase = normalizePathBase(model.PathBase);

    /**
     * Normalizes the application's URL path prefix.
     * @param {string} value Configured path base.
     * @returns {string} Normalized root-relative path base.
     */
    function normalizePathBase(value) {
        if (typeof value !== "string") {
            return "";
        }

        const trimmed = value.trim();
        if (!trimmed || trimmed === "/") {
            return "";
        }

        return "/" + trimmed.replace(/^\/+|\/+$/g, "");
    }

    /**
     * Escapes untrusted values before they enter generated HTML.
     * @param {string|number|boolean|null|undefined} value Value to encode.
     * @returns {string} HTML-escaped text.
     */
    function escapeHtml(value) {
        return String(value === null || value === undefined ? "" : value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function safeAttribute(value) {
        return escapeHtml(value);
    }

    /**
     * Writes generated markup through the Trusted Types policy.
     * @param {jQuery|Element} target DOM element or jQuery wrapper.
     * @param {string} value Markup generated from escaped values.
     * @returns {void}
     */
    function setHtml(target, value) {
        const element = target instanceof window.jQuery ? target[0] : target;
        if (!element) {
            return;
        }

        if (typeof value !== "string") {
            throw new TypeError("IdentityManager HTML sinks require a string.");
        }
        if (policyError) {
            throw new Error("Unable to initialize the IdentityManager Trusted Types policy: " + policyError.message);
        }

        element.innerHTML = htmlPolicy ? htmlPolicy.createHTML(value) : value;
    }

    function sameOriginUrl(candidate, fallback) {
        try {
            const url = new URL(candidate, window.location.origin);
            if (url.origin === window.location.origin &&
                (url.protocol === "http:" || url.protocol === "https:")) {
                return url.toString();
            }
        } catch {
            // Fall through to the caller's safe fallback.
        }
        return fallback;
    }

    /**
     * Resolves a configured absolute navigation target safely.
     * @param {string} path Configured navigation path.
     * @param {string} fallback Same-origin fallback path.
     * @returns {string} Safe absolute URL.
     */
    function safeLocalUrl(path, fallback) {
        if (typeof path !== "string" || !path.trim()) {
            return fallback;
        }

        const candidate = path.charAt(0) === "/" ? path : model.PathBase + "/" + path.replace(/^\/+/, "");
        return sameOriginUrl(candidate, fallback);
    }

    /**
     * Resolves login/logout routes beneath the application path base.
     * @param {string} path Configured authentication route.
     * @param {string} fallback Same-origin fallback path.
     * @returns {string} Safe mounted URL.
     */
    function safeMountedUrl(path, fallback) {
        if (typeof path !== "string" || !path.trim()) {
            return fallback;
        }

        const normalizedPath = path.trim();
        const isAlreadyMounted = model.PathBase &&
            (normalizedPath === model.PathBase || normalizedPath.indexOf(model.PathBase + "/") === 0);
        const candidate = normalizedPath.charAt(0) === "/"
            ? (isAlreadyMounted ? normalizedPath : model.PathBase + normalizedPath)
            : model.PathBase + "/" + normalizedPath.replace(/^\/+/, "");

        return sameOriginUrl(candidate, fallback);
    }

    /**
     * Validates API links before passing them to Fetch.
     * @param {string} value API-provided URL.
     * @returns {string} Validated same-origin URL.
     */
    function safeRequestUrl(value) {
        let url;
        try {
            url = new URL(String(value), window.location.origin);
        } catch (error) {
            throw new Error("The API returned an invalid request URL.", { cause: error });
        }

        if (url.origin !== window.location.origin ||
            (url.protocol !== "http:" && url.protocol !== "https:") ||
            url.username ||
            url.password) {
            throw new Error("The API returned an unsafe request URL.");
        }
        return url.toString();
    }

    function messageHtml(message, type) {
        if (!message) {
            return "";
        }

        const messages = Array.isArray(message) ? message : [message];
        return '<div class="alert alert-' + type + '"><strong>' +
            (type === "danger" ? "Error:" : "") +
            "</strong> " + escapeHtml(messages[0]) + "</div>";
    }

    /**
     * Extracts readable errors from supported API response formats.
     * @param {object|string|string[]|null} data Parsed response body.
     * @param {string} fallback Default error.
     * @returns {string[]} User-facing error messages.
     */
    function errorMessages(data, fallback) {
        if (!data) {
            return [fallback];
        }

        if (typeof data === "string") {
            return [data];
        }

        if (Array.isArray(data)) {
            return data.map(String);
        }

        if (Array.isArray(data.errors)) {
            return data.errors.map(String);
        }

        if (data.message) {
            return [String(data.message)];
        }

        if (data.title) {
            return [String(data.title)];
        }

        const values = Object.values(data).filter(function (value) {
            return Array.isArray(value);
        }).flat();

        return values.length ? values.map(String) : [fallback];
    }

    /**
     * Parses JSON or text responses without manufacturing an error for empty bodies.
     * @param {Response} response Fetch response.
     * @returns {Promise<object|string|null>} Parsed response body.
     */
    async function parseResponse(response) {
        const text = await response.text();
        if (!text) {
            return null;
        }

        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    /**
     * Sends an API request with CSRF protection and one-time session refresh.
     * @param {string} url Same-origin endpoint.
     * @param {object} options Fetch options.
     * @param {boolean} canRefresh Whether a 401 may trigger session refresh.
     * @returns {Promise<object|string|null>} Parsed response body.
     */
    async function request(url, options, canRefresh) {
        const requestUrl = safeRequestUrl(url);
        const settings = Object.assign({
            credentials: "same-origin",
            headers: { Accept: "application/json" }
        }, options || {});
        settings.headers = Object.assign({}, settings.headers);

        if (settings.body !== null && settings.body !== undefined && typeof settings.body !== "string") {
            settings.body = JSON.stringify(settings.body);
            settings.headers["Content-Type"] = "application/json";
        }

        if (settings.method && settings.method.toUpperCase() !== "GET") {
            const token = document.querySelector('input[name="__RequestVerificationToken"]');
            if (!token || !token.value) {
                throw new Error("The anti-forgery token is unavailable. Reload the page and try again.");
            }
            settings.headers.RequestVerificationToken = token.value;
        }

        const response = await fetch(requestUrl, settings);
        if (response.status === 401 && canRefresh !== false &&
            requestUrl !== safeRequestUrl(model.PathBase + "/api/login/refresh")) {
            if (!refreshRequest) {
                refreshRequest = request(model.PathBase + "/api/login/refresh", { method: "GET" }, false)
                    .finally(function () {
                        refreshRequest = null;
                    });
            }

            try {
                await refreshRequest;
                return request(requestUrl, options, false);
            } catch {
                resetLayout();
                model.ShowLoginButton = true;
                updateLayout();
                throw new Error("Session has expired");
            }
        }

        const data = await parseResponse(response);
        if (!response.ok) {
            if (response.status === 403) {
                throw new Error("You are not authorized to use this service.");
            }
            throw new Error(errorMessages(data, "The request failed.")[0]);
        }

        return data;
    }

    /**
     * Loads and caches IdentityManager endpoint metadata.
     * @returns {Promise<object>} IdentityManager metadata resource.
     */
    async function getApi() {
        if (api) return api;
        if (!apiPromise) {
            apiPromise = request(model.PathBase + "/api", { method: "GET" })
                .then(function (result) {
                    api = result;
                    return result;
                })
                .finally(function () {
                    apiPromise = null;
                });
        }
        return apiPromise;
    }

    /**
     * Replaces the main view and focuses its first available input.
     * @param {string} html Generated TrustedHTML input.
     * @returns {void}
     */
    function setView(html) {
        setHtml(content, html);
        const focus = content.find("input[autofocus]")[0] || content.find("input:visible")[0];
        if (focus) {
            focus.focus();
        }
    }

    function loadingHtml(label) {
        return '<div class="page-header"><h1>' + escapeHtml(label) +
            ' <span class="waiting label label-info">Loading...</span></h1></div>';
    }

    function resetLayout() {
        api = null;
        apiPromise = null;
        $("#idm-username").text("");
        navigation.empty();
    }

    /**
     * Rebuilds the navbar from available endpoint metadata.
     * @returns {void}
     */
    function updateLayout() {
        const links = api && api.links ? api.links : {};
        const items = [];
        if (links.users) {
            items.push(navItem("#/users/list", "All Users"));
        }
        if (links.createUser) {
            items.push(navItem("#/users/create", "New User"));
        }
        if (links.roles) {
            items.push(navItem("#/roles/list", "All Roles"));
        }
        if (links.createRole) {
            items.push(navItem("#/roles/create", "New Role"));
        }

        items.push(
            model.ShowLoginButton
                ? navItem("#/", "Login", "data-idm-action=\"login\"")
                : navItem("#/", "Logout", "data-idm-action=\"logout\"")
        );

        setHtml(navigation, items.join(""));
        $("#idm-username").text(api && api.data && api.data.currentUser ? api.data.currentUser.username : "");
        navigation.off("click.idm").on("click.idm", "[data-idm-action]", function (event) {
            event.preventDefault();
            if ($(this).attr("data-idm-action") === "login") {
                window.location.href = safeMountedUrl(model.LoginPath, model.PathBase + "/api/login");
            } else {
                window.location.href = safeMountedUrl(model.LogoutPath, model.PathBase + "/api/logout");
            }
        });
    }

    function navItem(href, label, extra) {
        return '<li><a href="' +
            safeAttribute(href) + '" ' + (extra || "") + ">" + escapeHtml(label) + "</a></li>";
    }

    /**
     * Produces a hash-based route while encoding route parameters.
     * @param {string} kind Resource type.
     * @param {string} action Resource action.
     * @param {string|number} value Optional resource identifier or filter.
     * @param {number} page Optional one-based page number.
     * @returns {string} Application hash route.
     */
    function routeHash(kind, action, value, page) {
        let hash = "#/" + kind + "/" + action;

        if (value !== undefined && value !== null && value !== "") {
            hash += "/" + encodeURIComponent(String(value));
            if (page !== undefined && page !== null && Number(page) > 1) {
                hash += "/" + encodeURIComponent(String(Math.max(1, Number(page))));
            }
        } else if (page !== undefined && page !== null && page > 1) {
            hash += "/" + encodeURIComponent(String(page));
        }

        return hash;
    }

    function pageButtons(pager, kind, filter) {
        const buttons = pagerButtons(pager);
        const list = buttons.map(function (button) {
            const enabled = button.enabled;
            const classes = (!enabled ? "disabled" : "") + (button.current ? " active" : "");
            const href = routeHash(kind, "list", filter, button.page);
            return '<li class="' + classes + '"><a href="' + (enabled ? safeAttribute(href) : "#") +
                '">' + escapeHtml(button.text) + "</a></li>";
        }).join("");

        return '<ul class="center-block pagination">' + list + "</ul>";
    }

    function pagerButtons(pager) {
        const button = function (text, page, enabled, current) {
            return { text: String(text), page: page, enabled: enabled, current: current };
        };
        const totalButtons = 7;
        let start = 1;

        if (pager.currentPage > Math.floor(totalButtons / 2)) {
            start = pager.currentPage - Math.floor(totalButtons / 2);
        }

        let end = start + totalButtons - 1;
        if (end >= pager.totalPages) {
            end = pager.totalPages;
        }
        if (pager.totalPages > totalButtons && end - start + 1 < totalButtons) {
            start = end - totalButtons + 1;
        }

        const previous = Math.max(1, pager.currentPage - 1);
        const next = Math.min(pager.totalPages, pager.currentPage + 1);
        const result = [
            button("«", 1, pager.currentPage > 1),
            button("‹", previous, pager.currentPage > 1)
        ];

        for (let index = start; index <= end; index += 1) {
            result.push(button(index, index, true, index === pager.currentPage));
        }

        result.push(button("›", next, pager.currentPage < pager.totalPages));
        result.push(button("»", pager.totalPages, pager.currentPage < pager.totalPages));
        return result;
    }

    function createPager(result) {
        const totalPages = Math.max(1, Math.ceil(result.total / pageSize));
        const requestedPage = Math.floor(result.start / pageSize) + 1;
        return {
            start: result.start,
            count: result.count,
            total: result.total,
            filter: result.filter,
            totalPages: totalPages,
            currentPage: Math.min(totalPages, Math.max(1, requestedPage))
        };
    }

    /**
     * Renders and binds the paged user or role list.
     * @param {"users"|"roles"} kind Resource type.
     * @param {string} filter Search filter.
     * @param {number|string} page One-based page number.
     * @returns {Promise<void>}
     */
    async function renderList(kind, filter, page) {
        const sequence = ++viewSequence;
        const plural = kind === "users" ? "Users" : "Roles";
        setView(loadingHtml(plural));

        try {
            const metadata = await getApi();
            if (sequence !== viewSequence) return;
            const endpoint = metadata.links[kind];
            const parsedPage = Number.parseInt(page || "1", 10);
            const currentPage = Number.isFinite(parsedPage) ? Math.max(1, parsedPage) : 1;
            const url = new URL(endpoint, window.location.origin);
            if (filter) {
                url.searchParams.set("filter", filter);
            }
            url.searchParams.set("start", String((currentPage - 1) * pageSize));
            url.searchParams.set("count", String(pageSize));
            const result = await request(url.toString(), { method: "GET" });
            if (sequence !== viewSequence) return;
            const data = result.data;
            const items = data.items || [];
            const pager = items.length || data.total ? createPager(data) : null;
            const rows = items.map(function (item) {
                const details = item.data || {};
                const secondaryColumn = kind === "users" ? details.username : details.description;
                return "<tr>" +
                    '<td>' + (item.links && item.links.detail
                        ? '<a href="' + routeHash(kind, "edit", details.subject) +
                        '" class="btn btn-primary btn-xs">edit</a>'
                        : "") + "</td>" +
                    "<td>" + escapeHtml(details.name) + "</td>" +
                    "<td>" + escapeHtml(secondaryColumn) + "</td>" +
                    "<td>" + escapeHtml(details.subject) + "</td>" +
                    "</tr>";
            }).join("");

            const html =
                '<div class="page-header"><h1>' + plural +
                (pager ? ' <span class="badge">' + pager.total + " found</span>" : "") +
                "</h1></div>" +
                '<form id="idm-search" class="form-group"><div class="col-sm-6"><div class="input-group form-group">' +
                '<input type="text" id="filter" class="form-control" placeholder="Filter" autofocus value="' +
                safeAttribute(filter || "") + '">' +
                '<span class="input-group-btn"><button class="btn btn-primary">Search</button></span>' +
                "</div></div></form>" +
                (items.length
                    ? '<div class="row"><table class="table table-condensed table-responsive table-striped xtable-bordered">' +
                        "<thead><tr><th></th><th>Name</th><th>" + (kind === "users" ? "Username" : "Description") +
                        "</th><th>Subject</th></tr></thead><tbody>" + rows + "</tbody></table></div>"
                    : '<div class="row"><div class="col-sm-8"><div class="alert alert-info">No ' + plural + " Found</div></div></div>") +
                (pager
                    ? '<div class="row"><div class="col-sm-8">' + pageButtons(pager, kind, filter) +
                        '</div><div class="col-sm-4 pager-text"><strong>Page</strong> <span class="badge bg-active">' +
                        pager.currentPage + '</span> <strong>of</strong> <span class="badge">' + pager.totalPages +
                        "</span></div></div>"
                    : "");

            setView(html);
        } catch (error) {
            setView('<div class="page-header"><h1>' + plural + "</h1></div>" +
                messageHtml(error.message || "Error getting " + plural.toLowerCase(), "danger"));
        }
    }

    function inputType(dataType) {
        switch (Number(dataType)) {
            case 1: return "password";
            case 2: return "email";
            case 3: return "url";
            case 4: return "number";
            default: return "text";
        }
    }

    function inputId(prefix, meta, index) {
        return prefix + "-" + index + "-" + String(meta.type || "property").replace(/[^A-Za-z0-9_-]/g, "_");
    }

    /**
     * Builds inputs for create forms from API property metadata.
     * @param {object[]} properties Property descriptors.
     * @param {string} prefix Input ID prefix.
     * @returns {string} Generated form markup.
     */
    function propertyFields(properties, prefix) {
        return properties.map(function (property, index) {
            const meta = property.meta;
            const id = inputId(prefix, meta, index);
            const required = meta.required ? " required" : "";
            const value = property.data === null || property.data === undefined ? "" : property.data;

            if (Number(meta.dataType) === 5) {
                return '<div class="form-group col-sm-6"><label for="' + id + '">' + escapeHtml(meta.name) +
                    ' <input type="checkbox" id="' + id + '" data-property-index="' + index + '"' +
                    (value ? " checked" : "") + "></label></div>";
            }

            if (Number(meta.dataType) === 1) {
                return '<div class="form-group col-sm-3"><label for="' + id + '">' + escapeHtml(meta.name) +
                    '</label><input type="password" class="form-control" id="' + id +
                    '" data-property-index="' + index + '" placeholder="' + safeAttribute(meta.name) +
                    '" required autocomplete="new-password"></div>' +
                    '<div class="form-group col-sm-3"><label for="' + id + '-confirm">Confirm ' +
                    escapeHtml(meta.name) + '</label><input type="password" class="form-control" id="' + id +
                    '-confirm" data-confirm-index="' + index + '" placeholder="Confirm ' +
                    safeAttribute(meta.name) + '" required autocomplete="new-password"></div>';
            }

            return '<div class="form-group col-sm-6"><label for="' + id + '">' + escapeHtml(meta.name) +
                '</label><input type="' + inputType(meta.dataType) + '" id="' + id +
                '" data-property-index="' + index + '" placeholder="' + safeAttribute(meta.name) +
                '" class="form-control" value="' + safeAttribute(value) + '"' + required +
                ' autocomplete="on"></div>';
        }).join("");
    }

    /**
     * Renders and binds user or role creation.
     * @param {"users"|"roles"} kind Resource type.
     * @returns {Promise<void>}
     */
    async function renderCreate(kind) {
        const sequence = ++viewSequence;
        const label = kind === "users" ? "User" : "Role";
        setView(loadingHtml("Create New " + label));

        try {
            const metadata = await getApi();
            if (sequence !== viewSequence) return;
            const linkName = kind === "users" ? "createUser" : "createRole";
            const createLink = metadata.links[linkName];
            if (!createLink) {
                setView('<div class="page-header"><h1>Create New ' + label + "</h1></div>" +
                    messageHtml("Create not supported", "danger"));
                return;
            }

            const properties = createLink.meta.map(function (item) {
                return { meta: item, data: Number(item.dataType) === 5 ? false : undefined };
            });
            setView(
                '<div class="page-header"><h1>Create New ' + label + "</h1></div>" +
                '<div id="idm-feedback"></div>' +
                '<form id="idm-create" class="form"><div class="row">' +
                propertyFields(properties, "create") +
                '</div><div class="row"><div class="col-sm-6">' +
                '<button class="btn btn-primary">Create</button><span id="idm-created-link"></span>' +
                "</div></div></form>"
            );

            const form = $("#idm-create");
            form.on("input", "[data-confirm-index]", function () {
                const index = $(this).attr("data-confirm-index");
                const original = form.find('[data-property-index="' + index + '"]')[0];
                this.setCustomValidity(this.value === original.value ? "" : "Confirm must match");
            });
            form.on("submit", async function (event) {
                event.preventDefault();
                if (!form[0].checkValidity()) {
                    form[0].reportValidity();
                    return;
                }

                const values = properties.map(function (property, index) {
                    const control = form.find('[data-property-index="' + index + '"]')[0];
                    const value = control.type === "checkbox" ? control.checked : control.value;
                    return { type: property.meta.type, value: String(value) };
                });

                try {
                    const created = await request(createLink.href, { method: "POST", body: values });
                    setHtml($("#idm-feedback"), messageHtml("Create Success", "success"));
                    setHtml($("#idm-created-link"),
                        ' <a class="btn btn-default" href="' +
                        routeHash(kind, "edit", created.data.subject) + '">Edit ' + label + " " +
                        escapeHtml(created.data.subject) + "</a>"
                    );
                } catch (error) {
                    setHtml($("#idm-feedback"), messageHtml(error.message, "danger"));
                }
            });
        } catch (error) {
            setView('<div class="page-header"><h1>Create New ' + label + "</h1></div>" +
                messageHtml(error.message, "danger"));
        }
    }

    /**
     * Builds an editor for one persisted property.
     * @param {object} property Property resource.
     * @param {number} index Property index.
     * @returns {string} Generated editor markup.
     */
    function propertyEditor(property, index) {
        const meta = property.meta;
        const id = inputId("edit", meta, index);
        const value = property.data === null || property.data === undefined ? "" : property.data;
        const dataType = Number(meta.dataType);

        if (dataType === 5) {
            return '<form class="form-inline idm-property-form" data-property-index="' + index +
                '"><div class="col-sm-12"><div class="form-group"><label for="' + id + '" class="column">' +
                escapeHtml(meta.name) + ' <input type="checkbox" class="user-edit-regular" id="' + id +
                '" name="data"' + (value ? " checked" : "") + "></label></div></div></form>";
        }

        const isPassword = dataType === 1;
        const required = meta.required || isPassword ? " required" : "";
        const standardInput =
            '<div class="form-group"><label for="' + id + '" class="column">' + escapeHtml(meta.name) +
            '</label><input type="' + inputType(dataType) + '" class="form-control ' +
            (isPassword ? "user-edit-regular" : "user-edit-wide") + '" id="' + id +
            '" name="data" placeholder="' + safeAttribute(meta.name) + '" value="' +
            (isPassword ? "" : safeAttribute(value)) + '"' + required +
            (isPassword ? ' autocomplete="new-password"' : "") + "></div>";
        const confirmation = isPassword
            ? '<div class="form-group"><input type="password" class="form-control user-edit-regular" id="' +
                id + '-confirm" name="confirm" placeholder="Confirm ' + safeAttribute(meta.name) +
                '" required autocomplete="new-password"></div>'
            : "";

        return '<form class="form-inline idm-property-form" data-property-index="' + index +
            '"><div class="col-sm-12">' + standardInput + confirmation +
            '<button type="submit" class="btn btn-primary">Set</button></div></form>';
    }

    /**
     * Updates a user or role property through its API link.
     * @param {object} property Property resource.
     * @param {boolean|number|string} value New value.
     * @returns {Promise<object|string|null>} Parsed update response.
     */
    async function updateProperty(property, value) {
        return request(property.links.update, {
            method: "PUT",
            headers: { "Content-Type": "text/plain; charset=utf-8" },
            body: String(value)
        });
    }

    /**
     * Loads the user detail resource and renders its editor.
     * @param {string} subject User subject.
     * @returns {Promise<void>}
     */
    async function renderUser(subject) {
        const sequence = ++viewSequence;
        setView(loadingHtml("Edit User"));
        try {
            const metadata = await getApi();
            if (sequence !== viewSequence) return;
            const user = await request(metadata.links.users + "/" + encodeURIComponent(subject), { method: "GET" });
            if (sequence !== viewSequence) return;
            drawUser(user);
        } catch (error) {
            setView('<div class="page-header"><h1>Edit User</h1></div>' + messageHtml(error.message, "danger"));
        }
    }

    /**
     * Renders and binds all user property, role, claim, and delete controls.
     * @param {object} user User detail resource.
     * @param {object} feedback Optional success feedback.
     * @returns {void}
     */
    function drawUser(user, feedback) {
        const data = user.data;
        const properties = data.properties || [];
        const roles = data.roles || [];
        const claims = data.claims && data.claims.data ? data.claims.data : [];
        const title = data.name || data.username || "";
        let activeTab = properties.length ? "properties" : (roles.length || data.roles ? "roles" : "claims");

        setView(
            '<div class="page-header"><h1>Edit User' + (title ? " : " + escapeHtml(title) : "") +
            ' <small class="subject">' + escapeHtml(data.subject) + "</small></h1></div>" +
            '<div id="idm-feedback">' + (feedback ? messageHtml(feedback.text, feedback.type) : "") + "</div>" +
            '<ul class="nav nav-tabs" role="tablist">' +
            (data.properties ? '<li class="' + (activeTab === "properties" ? "active" : "") +
                '"><a href="#user-properties" data-idm-tab="properties">Properties</a></li>' : "") +
            (data.roles ? '<li class="' + (activeTab === "roles" ? "active" : "") +
                '"><a href="#user-roles" data-idm-tab="roles">Roles</a></li>' : "") +
            (data.claims ? '<li class="' + (activeTab === "claims" ? "active" : "") +
                '"><a href="#user-claims" data-idm-tab="claims">Claims</a></li>' : "") +
            "</ul>" +
            '<div class="tab-content">' +
            '<div class="tab-pane ' + (activeTab === "properties" ? "active" : "") +
                '" id="user-properties">' + properties.map(function (property, index) {
                    return '<div class="line"><div class="row">' + propertyEditor(property, index) + "</div></div>";
                }).join("") + "</div>" +
            '<div class="tab-pane ' + (activeTab === "roles" ? "active" : "") + '" id="user-roles">' +
                (roles.length
                    ? '<div class="user-roles">' + roles.map(function (role, index) {
                        return '<label class="idm-role-form role-row" for="role-' + index +
                            '" data-role-index="' + index + '"><input type="checkbox" id="role-' + index +
                            '" name="data"' + (role.data ? " checked" : "") + '><strong>' +
                            escapeHtml(role.meta.type) + "</strong><span>" +
                            escapeHtml(role.meta.description) + "</span></label>";
                    }).join("") + "</div>"
                    : '<div class="row user-noroles"><div class="col-sm-8"><div class="alert alert-info"><p>No Roles For User</p></div></div></div>') +
            "</div>" +
            '<div class="tab-pane ' + (activeTab === "claims" ? "active" : "") + '" id="user-claims">' +
                '<div class="row section"><div class="col-sm-12"><form id="idm-add-claim" class="form-inline">' +
                '<div class="form-group"><label for="claim-type" class="column">Add Claim</label>' +
                '<input type="text" class="form-control user-edit-regular" id="claim-type" placeholder="Type" required>' +
                '</div><div class="form-group"><input type="text" class="form-control user-edit-regular" id="claim-value"' +
                ' placeholder="Value" required></div><button type="submit" class="btn btn-primary">Add</button></form></div></div>' +
                (claims.length
                    ? '<table class="table table-condensed table-responsive table-striped xtable-bordered"><thead><tr>' +
                        "<th></th><th>Type</th><th>Value</th></tr></thead><tbody>" +
                        claims.map(function (claim, index) {
                            return '<tr><td><button class="btn btn-warning btn-xs idm-remove-claim" data-claim-index="' +
                                index + '">delete</button></td><td>' + escapeHtml(claim.data.type) +
                                "</td><td>" + escapeHtml(claim.data.value) + "</td></tr>";
                        }).join("") + "</tbody></table>"
                    : '<div class="row"><div class="col-sm-8"><div class="alert alert-info"><p>No Claims For User</p></div></div></div>') +
            "</div></div>" +
            (user.links && user.links.delete
                ? '<div class="row section"><div class="col-sm-12"><button type="button" id="idm-delete-user"' +
                    ' class="btn btn-primary">Delete User</button></div></div>'
                : "") +
            confirmationModal("idm-delete-user-modal", "Delete", "Are you sure you want to delete user <strong>" +
                escapeHtml(data.name || title) + "</strong> (<em>" + escapeHtml(data.subject) + "</em>)?")
        );

        content.off(".idm-user");
        content.on("click.idm-user", "[data-idm-tab]", function (event) {
            event.preventDefault();
            const selected = $(this).attr("data-idm-tab");
            content.find("[data-idm-tab]").parent().removeClass("active");
            $(this).parent().addClass("active");
            content.find(".tab-pane").removeClass("active");
            $("#user-" + selected).addClass("active");
        });

        content.on("submit.idm-user", ".idm-property-form", async function (event) {
            event.preventDefault();
            const form = $(this);
            const index = Number(form.attr("data-property-index"));
            const field = form.find('[name="data"]')[0];
            const confirmation = form.find('[name="confirm"]')[0];
            if (confirmation) {
                confirmation.setCustomValidity(confirmation.value === field.value ? "" : "Confirm must match");
            }
            if (!form[0].checkValidity()) {
                form[0].reportValidity();
                return;
            }

            try {
                const value = field.type === "checkbox" ? field.checked : field.value;
                const property = properties[index];
                await updateProperty(property, value);
                await reloadDetail("users", data.subject, properties[index].meta.name +
                    (Number(properties[index].meta.dataType) === 1 ? " Changed" : " Changed to: " + value));
            } catch (error) {
                showFeedback(error.message, "danger");
            }
        });

        content.on("input.idm-user", '.idm-property-form [name="confirm"]', function () {
            const form = $(this).closest("form");
            const value = form.find('[name="data"]').val();
            this.setCustomValidity(this.value === value ? "" : "Confirm must match");
        });

        content.on("change.idm-user", '.idm-property-form input[type="checkbox"]', async function () {
            const form = $(this).closest("form");
            const index = Number(form.attr("data-property-index"));
            try {
                await updateProperty(properties[index], this.checked);
                await reloadDetail("users", data.subject, properties[index].meta.name + " Changed to: " + this.checked);
            } catch (error) {
                $(this).prop("checked", !this.checked);
                showFeedback(error.message, "danger");
            }
        });

        content.on("change.idm-user", ".idm-role-form input", async function () {
            const index = Number($(this).closest(".idm-role-form").attr("data-role-index"));
            const role = roles[index];
            try {
                await request(this.checked ? role.links.add : role.links.remove, { method: this.checked ? "POST" : "DELETE" });
                await reloadDetail("users", data.subject, (this.checked ? "Role Added : " : "Role Removed : ") + role.meta.type);
            } catch (error) {
                $(this).prop("checked", !this.checked);
                showFeedback(error.message, "danger");
            }
        });

        content.on("submit.idm-user", "#idm-add-claim", async function (event) {
            event.preventDefault();
            const claim = { type: $("#claim-type").val(), value: $("#claim-value").val() };
            try {
                await request(data.claims.links.create, { method: "POST", body: claim });
                await reloadDetail("users", data.subject, "Claim Added : " + claim.type + ", " + claim.value);
            } catch (error) {
                showFeedback(error.message, "danger");
            }
        });

        content.on("click.idm-user", ".idm-remove-claim", async function () {
            const claim = claims[Number($(this).attr("data-claim-index"))];
            try {
                await request(claim.links.delete, { method: "DELETE" });
                await reloadDetail("users", data.subject, "Claim Removed : " + claim.data.type + ", " + claim.data.value);
            } catch (error) {
                showFeedback(error.message, "danger");
            }
        });

        content.on("click.idm-user", "#idm-delete-user", function () {
            showModal("idm-delete-user-modal");
        });
        content.on("click.idm-user", "#idm-delete-user-modal [data-confirm]", async function () {
            try {
                await request(user.links.delete, { method: "DELETE" });
                hideModal("idm-delete-user-modal");
                setView(messageHtml("User Deleted", "success"));
            } catch (error) {
                hideModal("idm-delete-user-modal");
                showFeedback(error.message, "danger");
            }
        });
    }

    /**
     * Reloads a user or role detail after a successful mutation.
     * @param {"users"|"roles"} kind Resource type.
     * @param {string} subject Resource subject.
     * @param {string} message Success feedback.
     * @returns {Promise<void>}
     */
    async function reloadDetail(kind, subject, message) {
        const metadata = await getApi();
        const detail = await request(metadata.links[kind] + "/" + encodeURIComponent(subject), { method: "GET" });
        const feedback = { text: message, type: "success" };
        if (kind === "users") drawUser(detail, feedback);
        else drawRole(detail, feedback);
    }

    /**
     * Loads the role detail resource and renders its editor.
     * @param {string} subject Role subject.
     * @returns {Promise<void>}
     */
    async function renderRole(subject) {
        const sequence = ++viewSequence;
        setView(loadingHtml("Edit Role"));
        try {
            const metadata = await getApi();
            if (sequence !== viewSequence) return;
            const role = await request(metadata.links.roles + "/" + encodeURIComponent(subject), { method: "GET" });
            if (sequence !== viewSequence) return;
            drawRole(role);
        } catch (error) {
            setView('<div class="page-header"><h1>Edit Role</h1></div>' + messageHtml(error.message, "danger"));
        }
    }

    /**
     * Renders and binds role property and delete controls.
     * @param {object} role Role detail resource.
     * @param {object} feedback Optional success feedback.
     * @returns {void}
     */
    function drawRole(role, feedback) {
        const data = role.data;
        const properties = data.properties || [];
        setView(
            '<div class="page-header"><h1>Edit Role' + (data.name ? " : " + escapeHtml(data.name) : "") +
            ' <small class="subject">' + escapeHtml(data.subject) + "</small></h1></div>" +
            '<div id="idm-feedback">' + (feedback ? messageHtml(feedback.text, feedback.type) : "") + "</div>" +
            (data.properties
                ? '<ul class="nav nav-tabs" role="tablist"><li class="active"><a href="#role-properties">Properties</a></li></ul>' +
                    '<div class="tab-content"><div class="tab-pane active" id="role-properties">' +
                    properties.map(function (property, index) {
                        return '<div class="line"><div class="row">' + propertyEditor(property, index) + "</div></div>";
                    }).join("") + "</div></div>"
                : "") +
            (role.links && role.links.delete
                ? '<div class="row section"><div class="col-sm-12"><button type="button" id="idm-delete-role"' +
                    ' class="btn btn-primary">Delete Role</button></div></div>'
                : "") +
            confirmationModal("idm-delete-role-modal", "Delete", "Are you sure you want to delete role <strong>" +
                escapeHtml(data.name) + "</strong> (<em>" + escapeHtml(data.subject) + "</em>)?")
        );

        content.off(".idm-role");
        content.on("submit.idm-role", ".idm-property-form", async function (event) {
            event.preventDefault();
            const form = $(this);
            const index = Number(form.attr("data-property-index"));
            const field = form.find('[name="data"]')[0];
            const confirmation = form.find('[name="confirm"]')[0];
            if (confirmation) {
                confirmation.setCustomValidity(confirmation.value === field.value ? "" : "Confirm must match");
            }
            if (!form[0].checkValidity()) {
                form[0].reportValidity();
                return;
            }

            try {
                const value = field.type === "checkbox" ? field.checked : field.value;
                await updateProperty(properties[index], value);
                await reloadDetail("roles", data.subject, properties[index].meta.name +
                    (Number(properties[index].meta.dataType) === 1 ? " Changed" : " Changed to: " + value));
            } catch (error) {
                showFeedback(error.message, "danger");
            }
        });
        content.on("input.idm-role", '.idm-property-form [name="confirm"]', function () {
            const form = $(this).closest("form");
            this.setCustomValidity(this.value === form.find('[name="data"]').val() ? "" : "Confirm must match");
        });
        content.on("change.idm-role", '.idm-property-form input[type="checkbox"]', async function () {
            const index = Number($(this).closest("form").attr("data-property-index"));
            try {
                await updateProperty(properties[index], this.checked);
                await reloadDetail("roles", data.subject, properties[index].meta.name + " Changed to: " + this.checked);
            } catch (error) {
                $(this).prop("checked", !this.checked);
                showFeedback(error.message, "danger");
            }
        });
        content.on("click.idm-role", "#idm-delete-role", function () {
            showModal("idm-delete-role-modal");
        });
        content.on("click.idm-role", "#idm-delete-role-modal [data-confirm]", async function () {
            try {
                await request(role.links.delete, { method: "DELETE" });
                hideModal("idm-delete-role-modal");
                setView(messageHtml("Role Deleted", "success"));
            } catch (error) {
                hideModal("idm-delete-role-modal");
                showFeedback(error.message, "danger");
            }
        });
    }

    function confirmationModal(id, action, body) {
        return '<div class="modal" id="' + id + '" tabindex="-1" role="dialog" aria-hidden="true">' +
            '<div class="modal-dialog modal-sm"><div class="modal-content"><div class="modal-header">' +
            '<h4 class="modal-title">Confirm ' + escapeHtml(action) + '</h4></div><div class="modal-body">' +
            body + '</div><div class="modal-footer"><button type="button" class="btn btn-default" ' +
            'data-bs-dismiss="modal">No</button><button type="button" class="btn btn-primary" data-confirm>' +
            "Yes</button></div></div></div></div>";
    }

    function modalInstance(id) {
        const element = document.getElementById(id);
        return element && window.bootstrap
            ? bootstrap.Modal.getOrCreateInstance(element)
            : null;
    }

    function showModal(id) {
        const instance = modalInstance(id);
        if (instance) {
            instance.show();
        }
    }

    function hideModal(id) {
        const instance = modalInstance(id);
        if (instance) {
            instance.hide();
        }
    }

    /**
     * Displays application-level feedback inside the current view.
     * @param {string|string[]} text Feedback or errors.
     * @param {string} type Bootstrap alert type.
     * @returns {void}
     */
    function showFeedback(text, type) {
        setHtml($("#idm-feedback"), messageHtml(text, type));
    }

    /**
     * Renders the welcome view and optional login action.
     * @returns {void}
     */
    function renderHome() {
        setView(
            '<div class="jumbotron"><h1><img class="logo" src="' +
            safeAttribute(model.PathBase + "/assets/Content.logo.png") +
            '" alt=""> IdentityManager2</h1><p>Manage your identities.</p>' +
            (model.ShowLoginButton ? '<button id="idm-home-login" class="btn btn-primary btn-lg">Login</button>' : "") +
            "</div>"
        );
        if (model.ShowLoginButton) {
            $("#idm-home-login").on("click", function () {
                window.location.href = safeMountedUrl(model.LoginPath, model.PathBase + "/api/login");
            });
        }
    }

    /**
     * Parses the current hash route into decoded segments.
     * @returns {string[]} Route segments.
     */
    function routeParts() {
        const raw = window.location.hash.replace(/^#\/?/, "");
        if (!raw) {
            return [];
        }

        return raw.split("/").map(function (part) {
            try {
                return decodeURIComponent(part);
            } catch {
                return part;
            }
        });
    }

    /**
     * Dispatches the current hash route to the matching view.
     * @returns {Promise<void>}
     */
    async function route() {
        viewSequence += 1;
        content.off(".idm-user").off(".idm-role");
        const parts = routeParts();
        if (!parts.length || (parts.length === 1 && parts[0] === "")) {
            renderHome();
            return;
        }

        const kind = parts[0];
        const action = parts[1];
        if ((kind !== "users" && kind !== "roles") || !action) {
            window.location.hash = "#/";
            return;
        }

        if (action === "list") {
            const second = parts[2] || "";
            const isPageOnly = parts.length === 3 && /^\d+$/.test(second);
            const filter = isPageOnly ? "" : second;
            const page = isPageOnly ? second : (parts[3] || 1);
            await renderList(kind, filter, page);
            return;
        }

        if (action === "create") {
            await renderCreate(kind);
            return;
        }

        if (action === "edit" && parts[2]) {
            if (kind === "users") {
                await renderUser(parts[2]);
            } else {
                await renderRole(parts[2]);
            }
            return;
        }

        window.location.hash = "#/";
    }

    /**
     * Initializes metadata-driven navigation and the active route.
     * @returns {Promise<void>}
     */
    async function initialize() {
        if (policyError) {
            throw new Error("Unable to initialize the IdentityManager Trusted Types policy.", { cause: policyError });
        }

        content.on("click.idm-pager", ".pagination li.disabled a", function (event) {
            event.preventDefault();
            event.stopImmediatePropagation();
        });
        content.on("submit.idm-search", "#idm-search", function (event) {
            event.preventDefault();
            const kind = window.location.hash.indexOf("/roles/") >= 0 ? "roles" : "users";
            const value = $(this).find("#filter").val().trim();
            window.location.hash = routeHash(kind, "list", value, 1);
        });

        $("#idm-title-link").attr(
            "href",
            safeLocalUrl(model.TitleNavBarLinkTarget, model.PathBase || "/")
        );

        if (!model.ShowLoginButton) {
            try {
                await getApi();
                updateLayout();
            } catch (error) {
                resetLayout();
                setView(messageHtml(error.message, "danger"));
                return;
            }
        } else {
            updateLayout();
        }

        await route();
    }

    $(window).on("hashchange", function () {
        route().catch(function (error) {
            setView(messageHtml(error.message, "danger"));
        });
    });

    initialize().catch(function (error) {
        setView(messageHtml(error.message || "Failed to initialize IdentityManager.", "danger"));
    });
})(jQuery, window, document);
