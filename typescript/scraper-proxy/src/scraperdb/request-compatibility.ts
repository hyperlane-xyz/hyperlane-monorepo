import { type DocumentNode, Kind, visit } from 'graphql';

export function stripUnusedVariables(document: DocumentNode): DocumentNode {
  if (
    !document.definitions.some(
      (node) =>
        node.kind === Kind.OPERATION_DEFINITION &&
        node.variableDefinitions?.length,
    )
  )
    return document;

  const used = new Set<string>();
  visit(document, {
    VariableDefinition: () => false,
    Variable: ({ name }) => {
      used.add(name.value);
    },
  });
  // References can live in fragments, but declarations are always top-level.
  return {
    ...document,
    definitions: document.definitions.map((node) =>
      node.kind === Kind.OPERATION_DEFINITION
        ? {
            ...node,
            variableDefinitions: node.variableDefinitions?.filter(
              ({ variable }) => used.has(variable.name.value),
            ),
          }
        : node,
    ),
  };
}
