/* Generated from JSON Schema. Do not edit directly. */

export type RoleName =
  | 'intake'
  | 'collect'
  | 'plan'
  | 'build'
  | 'qa'
  | 'security_review'
  | 'review'
  | 'docs_research'
  | 'docs_user'
  | 'docs_technical'
  | 'docs_review'
  | 'ui'
  | 'ui_refine'
  | 'visual'
  | 'improve';

export interface ProjectConfig {
  schema_version: 1;
  project: {
    id: string;
    name: string;
    repository: {
      owner: string;
      name: string;
      remote: string;
    };
    github_project: {
      owner: string;
      number: number;
      status_columns?: StatusColumns;
    };
  };
  branches: {
    production: string;
    test: string;
    feature_prefix: string;
  };
  test_integration: {
    mode: 'pull_request' | 'direct_merge';
    merge_method: 'merge' | 'squash' | 'rebase';
    auto_merge: boolean;
  };
  verification: {
    /**
     * @minItems 1
     */
    commands: [
      {
        id: string;
        command: string;
        /**
         * @minItems 1
         */
        stages: ['test_verification' | 'master_pr', ...('test_verification' | 'master_pr')[]];
        timeout_seconds: number;
      },
      ...{
        id: string;
        command: string;
        /**
         * @minItems 1
         */
        stages: ['test_verification' | 'master_pr', ...('test_verification' | 'master_pr')[]];
        timeout_seconds: number;
      }[]
    ];
  };
  preview: {
    adapter: 'existing_command' | 'docker_compose' | 'kubernetes' | 'storybook' | 'manual';
    reuse_running: boolean;
    start_if_needed: boolean;
    stop_policy: 'only_owned' | 'never';
    url: string;
    healthcheck: {
      path: string;
      expected_status: number;
      timeout_seconds: number;
    };
    config: {
      [k: string]: unknown;
    };
  };
  documentation: {
    language: string;
    user_path: string;
    technical_path: string;
    assets_path: string;
    feature_map: string;
    bootstrap_on_setup: 'create_or_align' | 'validate_only' | 'skip';
    screenshots: {
      required_when_visual: true;
      /**
       * @minItems 1
       */
      viewports: [
        {
          name: string;
          width: number;
          height: number;
        },
        ...{
          name: string;
          width: number;
          height: number;
        }[]
      ];
      privacy: 'local' | 'review_required' | 'publishable';
    };
  };
  providers: {
    default_profile: string;
    roles: {
      intake?: RoleProvider;
      collect?: RoleProvider;
      plan?: RoleProvider;
      build?: RoleProvider;
      qa?: RoleProvider;
      security_review?: RoleProvider;
      review?: RoleProvider;
      docs_research?: RoleProvider;
      docs_user?: RoleProvider;
      docs_technical?: RoleProvider;
      docs_review?: RoleProvider;
      ui?: RoleProvider;
      ui_refine?: RoleProvider;
      visual?: RoleProvider;
      improve?: RoleProvider;
    };
  };
  integrations: {
    sentry?: {
      enabled: boolean;
      host: string;
      organization: string;
      project: string;
      environment: string;
      credential_ref: string;
      intake: {
        destination: 'triage' | 'backlog' | 'review_only';
        min_events: number;
        min_users: number;
      };
    };
  };
  execution: {
    max_concurrent_runs: number;
    max_attempts_per_role: number;
    no_progress_cycles: number;
    max_question_rounds?: number;
  };
  questions?: {
    github_mirror?: boolean;
  };
}
export interface StatusColumns {
  backlog: string;
  ready: string;
  in_progress: string;
  review: string;
  done: string;
}
export interface RoleProvider {
  profile: string;
  independent_from?: RoleName[];
}
