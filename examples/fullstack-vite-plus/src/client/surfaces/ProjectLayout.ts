import { defineSurface } from "@doeixd/uivm/client";
import { h, useValue } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { route } from "../../shared/tables.js";
import { activeProjectView } from "../../shared/views.js";
import { IssuesIcon, SearchIcon, SettingsIcon } from "../icons.js";
import { FeedbackService, RouterService } from "../services.js";

/**
 * Persistent nested layout for `/projects/:projectId/*`:
 * stays mounted with zero DOM tear-down or view re-subscription across
 * `issues` <-> `issueDetail` <-> `settings` child transitions!
 */
export const ProjectLayout = defineSurface(
  {
    views: { project: activeProjectView },
    state: { route },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req, props: { readonly child: HTMLElement; readonly params: Readonly<Record<string, string>> }) => {
    const routeState = useValue(req.state.route);
    const projectId = props.params.projectId || req.state.route.get().projectId;

    return h.div(
      [
        h.Class("project-layout"),
        h.Attr("data-project-layout", projectId),
      ],
      [
        h.header([h.Class("project-header")], [
          h.div([h.Class("project-header-inner")], [
            h.div([h.Class("project-header-title")], [
              h.a(
                [
                  h.Class("header-crumb-link"),
                  ...routerLink(req.services.router.ivm, "overview"),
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
                    h.Class(() => ({
                      tab: true,
                      active:
                        routeState().page === "issues" ||
                        routeState().page === "issueDetail",
                    })),
                    ...routerLink(req.services.router.ivm, "issues", { projectId }),
                  ],
                  [IssuesIcon(13), h.span([], ["Issues"])],
                ),
                h.a(
                  [
                    h.Class(() => ({
                      tab: true,
                      active: routeState().page === "settings",
                    })),
                    h.Attr("data-nav-settings", "true"),
                    ...routerLink(req.services.router.ivm, "settings", { projectId }),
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
                  h.Title("Command Palette (Ctrl/Cmd + K)"),
                  h.OnClick(() => req.services.feedback.openPalette()),
                ],
                [SearchIcon(12), h.span([h.Class("header-cmd-key")], ["⌘K"])],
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
