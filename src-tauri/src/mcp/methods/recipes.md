# Method: recipes

A recipe answers a common question across business systems with a ready-made data preparation, analysis boards and controls. `recipe_list` gives the catalog and the recipes installed in the project. `board_reference`, section Recipes, lists the tools and errors.

## When it applies

- The person names systems (an ERP, a CRM, accounting) and a question that the `questions` of a recipe in `recipe_list` answer.
- The person asks for a recipe, a template or a standard analysis for their systems.

When no recipe fits, follow the method of the question and `data-preparation`.

Say "receta", "instalar", "control" and "hallazgo". Name each system with the person's words or its `label`.

## Steps

1. Call `recipe_list`. Keep the recipes whose `questions` and `systems` match what the person said. A recipe in `installed` is already in the project: open its boards with `board_open` and do not install it again.
2. Tell the person in at most three lines what the recipe answers, which systems it reads and what `requires` asks of each. Ask before installing.
3. For each role whose type is not `FILE`, find a connection of that type with `connection_list` and check it with `connection_test`. When there is none, ask the person to create it.
4. Change a parameter only when the person's words call for a value other than the default.
5. Call `recipe_install`, then `prep_status` on `prepBoardId` until the run ends.
6. When a source fails, its error names what the system refused: a permission, an object or a field. Tell the person which system and what is missing.
7. For a `FILE` role, ask for the file, load it with `prep_load_file` and call `prep_run`.
8. When the run is done, check the rows with `prep_tables`, open the first analysis board, and say what each control found: the rows of its table on the controls board.

## Pitfalls

- `table_name_taken`: other boards of the project publish tables of the recipe. Ask the person before removing those boards. Do not rename the recipe's tables.
- A figure from a table whose `quality` is `example` or `sample` is not a finding.
