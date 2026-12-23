# Save plans and review findings

When you use **Agent Implementation Lifecycle** to develop a feature, Copilot
works through the scope, implementation plan, review findings, and decisions
about what to change. You can let the session decide how to present that work
or tell it what you want to keep.

## Tell Copilot what you need

In **Agent Implementation Lifecycle** v3, leave **Review Output Instructions
(Optional)** blank to let the session choose. To keep a particular record,
describe it in your own words before starting the workflow:

```text
Keep the plan and review findings together. Summarize what we decided
and flag any questions I still need to answer.
```

You can specify just one stage, such as “Summarize the plan in chat.” Copilot
chooses how to present the other stages and keeps references to local evidence.
If the field is missing, check the version of your [editable workflow](../reference/storage.md#data-locations).

## Check the result

At each review, check that the plan reflects the agreed scope and that the
findings distinguish completed changes from open questions. If you asked
Copilot to save a document, open it and verify the changes before approving.

Choosing how to receive findings does not authorize Copilot to publish or
update a pull request. See [Code review and approval](../explanation/lifecycle-review.md).
