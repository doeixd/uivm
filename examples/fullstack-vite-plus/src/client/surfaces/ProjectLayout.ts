import { defineSurface } from "@doeixd/uivm/client";
import { h } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { activeProjectView } from "../../shared/views.js";
import { CommandKeyIcon, IssuesIcon, SearchIcon, SettingsIcon } from "../icons.js";
import { FeedbackService, RouterService } from "../services.js";

/**
 * Persistent nested layout for `/projects/:projectId/*`:
 * stays mounted with zero DOM tear-down or view re-subscription across
 * `issues` <-> `issueDetail` <-> `settings` child transitions!
 */
export const ProjectLayout = defineSurface(
  {
    views: { project: activeProjectView },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req, props: { readonly child: HTMLElement; readonly params: Readonly<Record<string, string>> }) => {
    const projectParams = () => ({
      projectId: props.params.projectId || req.services.router.params().projectId || "p-core",
    });

    return h.div(
      [
        h.Class("project-layout"),
        h.Attr("data-project-layout", () => projectParams().projectId),
      ],
      [
        h.header([h.Class("project-header")], [
          h.div([h.Class("project-header-inner")], [
            h.div([h.Class("project-header-title")], [
              h.a(
                [
                  h.Class("header-crumb-link"),
                  ...routerLink(req.services.router, "overview"),
                ],
                ["Workspace"],
              ),
              h.span([h.Class("crumb-sep")], ["/"]),
              h.matchOne(req.views.project, {
                onEmpty: () => h.span([h.Class("header-project-name")], ["Project"]),
                onSuccess: (p) => [
                  h.span([h.Class("dot"), h.Style(() => ({ background: p().color }))]),
                  h.span([h.Class("header-project-name")], [h.text(() => p().name)]),
                ],
              }),
            ]),
            h.div([h.Class("header-actions")], [
              h.nav([h.Class("tabs")], [
                h.a(
                  [
                    h.Class("tab"),
                    ...routerLink(req.services.router, "issues", projectParams, undefined, {
                      activeClass: "active",
                      activeIds: ["projectIndex", "issues", "issueDetail"],
                    }),
                  ],
                  [IssuesIcon(13), h.span([], ["Issues"])],
                ),
                h.a(
                  [
                    h.Class("tab"),
                    h.Attr("data-nav-settings", "true"),
                    ...routerLink(req.services.router, "settings", projectParams, undefined, {
                      activeClass: "active",
                    }),
                  ],
                  [SettingsIcon(13), h.span([], ["Settings"])],
                ),
              ]),
              h.span([h.Class("header-divider"), h.Attr("aria-hidden", "true")]),
              h.button(
                [
                  h.Type("button"),
                  h.Class("header-cmd-btn"),
                  h.Attr("data-open-palette", "true"),
                  h.Attr("aria-label", "Open command palette"),
                  h.Title("Command Palette (Ctrl/Cmd + K)"),
                  h.OnClick(() => req.services.feedback.openPalette()),
                ],
                [SearchIcon(14), h.span([h.Class("header-cmd-key")], [CommandKeyIcon(), "K"])],
              ),
              h.button(
                [
                  h.Type("button"),
                  h.Class("header-help-btn"),
                  h.Attr("data-open-shortcuts", "true"),
                  h.Attr("aria-label", "Keyboard & Vim Shortcuts"),
                  h.Title("Keyboard & Vim Shortcuts (?)"),
                  h.OnClick(() => req.services.feedback.toggleShortcuts()),
                ],
                ["?"],
              ),
            ]),
          ]),
        ]),
        props.child,
      ],
    );
  },
);
