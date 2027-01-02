// Finds the promises of the background's scripts that nobody waits for and that have no catch. When such a promise
// rejects, the background has an unhandled rejection: only the browser's console shows it, and the list that the
// background keeps of its errors (reportFailure in extension/errors.js) never gets it. check.mjs runs this for the
// background's projects, and fails for a place that floating-allowed.mjs does not list.
//
// A place is an expression whose type is a promise for TypeScript (anything with a `then`), whose value nobody takes,
// and whose chain does not end in a handler for a rejection. Nobody takes the value of:
//
//   - a statement that is only the expression, with or without `void` in front: `save();`, `void save();`
//   - the operand of `void` anywhere: `return void save();`, `() => void save()`
//   - in those two, the right side of `&&`, `||` and `??`, and both sides of `? :` and of a comma
//   - what a callback returns, where the parameter that it is the argument for is declared to return nothing, as the
//     listener of `browser.tabs.onCreated.addListener`, the callback of `forEach` or the executor of `new Promise`, or
//     is declared as `Function`, as the handler of `setTimeout`. For a callback without `async`, each promise that it
//     returns is a place. An `async` callback is one place as a whole: its promise rejects when anything in it throws.
//     So is a function that is passed by its name and returns a promise.
//   - the same for the listener of any `addListener` whose event has no type, as a port's in a closure
//   - the same for a function that is assigned to a field whose type returns nothing. The handlers of the DOM, such as
//     `onmessage`, are declared to return `any`, so a function for one of them is not found.
//
// A handler for a rejection is `.catch(f)` or `.then(f, g)` at the end of the chain, also with `.finally(f)` behind it.
// An `async` function that is called on the spot, or is such a callback, counts as handled when its body is one `try`
// with a `catch`.
//
// Not found: a promise that is kept (in a variable, a field, a list, an argument) and never awaited; one that
// TypeScript sees as `any`, as what a function without types returns; a callback for a parameter without a type
// (`any`), for one that may return anything (`any`, `unknown`) or a promise, as the listener of runtime.onMessage, whose
// rejection the browser gives to the page that asked, or for one that is no function type, as a type parameter; a
// function in an object that is passed on; and what a handler throws itself.
import {SyntaxKind} from "typescript/ast";
import {API, TypeFlags} from "typescript/sync";

const ASSIGNMENTS = new Set([
  SyntaxKind.EqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
]);
const SHORT_CIRCUITS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);
const FUNCTIONS = new Set([
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionExpression,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.Constructor,
]);
// Arguments that are no function, whatever their type is.
const NEVER_CALLBACKS = new Set([
  SyntaxKind.StringLiteral,
  SyntaxKind.NumericLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateExpression,
  SyntaxKind.ObjectLiteralExpression,
  SyntaxKind.ArrayLiteralExpression,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.SpreadElement,
  SyntaxKind.PrefixUnaryExpression,
  SyntaxKind.NewExpression,
]);

const unwrapped = node => {
  while (node.kind === SyntaxKind.ParenthesizedExpression || node.kind === SyntaxKind.NonNullExpression) {
    node = node.expression;
  }
  return node;
};
const isAsync = node => node.modifiers?.some(modifier => modifier.kind === SyntaxKind.AsyncKeyword) ?? false;

// Whether the body of a function is nothing but a `try` with a `catch`.
function catchesItself(body) {
  if (body?.kind !== SyntaxKind.Block || body.statements.length !== 1) return false;
  const [only] = body.statements;
  return only.kind === SyntaxKind.TryStatement && Boolean(only.catchClause);
}

// Whether the chain ends in a handler for a rejection.
function handles(node) {
  node = unwrapped(node);
  if (node.kind !== SyntaxKind.CallExpression) return false;
  const callee = unwrapped(node.expression);
  // An async function that is called on the spot.
  if (FUNCTIONS.has(callee.kind)) return isAsync(callee) && catchesItself(callee.body);
  if (callee.kind !== SyntaxKind.PropertyAccessExpression) return false;
  const method = callee.name.text;
  if (method === "catch") return node.arguments.length >= 1;
  if (method === "then") return node.arguments.length >= 2;
  if (method === "finally") return handles(callee.expression);
  return false;
}

// Types that are never a promise and never a function, by their flags alone.
const PLAIN = TypeFlags.Primitive | TypeFlags.AnyOrUnknown | TypeFlags.Never | TypeFlags.NonPrimitive;

// What is asked about the types of one project, each answer kept by the type's ID.
function typeQuestions() {
  const memo = (answers, ask) => type => {
    if (type.flags & PLAIN) return false;
    if (!answers.has(type.id)) answers.set(type.id, ask(type));
    return answers.get(type.id);
  };
  const isAnything = type => Boolean(type.flags & TypeFlags.AnyOrUnknown);
  const parts = type => (type.isUnionType() ? type.getTypes() : [type]);
  const isThenable = memo(new Map(), type =>
    parts(type).some(part => !(part.flags & PLAIN) && Boolean(part.getProperty("then"))),
  );
  const returns = (type, test) =>
    parts(type).some(part => part.getCallSignatures().some(signature => test(signature.getReturnType())));
  const returnsPromise = memo(new Map(), type => returns(type, isThenable));
  // Whether whoever gets a function for a parameter or a field of this type takes nothing that it returns: every
  // function type in it returns neither a promise nor anything at all (`any`, `unknown`), or it is `Function`, which
  // says nothing about a result, as for setTimeout. A type that is no function, such as a type parameter, is left alone.
  const takesNothing = memo(new Map(), type => {
    let isFunction = false;
    for (const part of parts(type)) {
      if (isAnything(part)) return false;
      if (part.flags & PLAIN) continue;
      if (returns(part, returned => isAnything(returned) || isThenable(returned))) return false;
      isFunction ||= part.getCallSignatures().length > 0 || part.getSymbol()?.name === "Function";
    }
    return isFunction;
  });
  return {isAnything, isThenable, returnsPromise, takesNothing};
}

// The places in one script of a project, as [{node, kind}]. `checker` is the project's.
function placesIn(checker, source, {isAnything, isThenable, returnsPromise, takesNothing}) {
  // What the first pass finds by the syntax alone. A place with an `owner` is one only when its callback is given away.
  const leaves = [];
  const named = [];
  const asyncCallbacks = [];

  // The expressions that a promise can come out of when nobody takes the value of `node`. What is behind a `void` is
  // found on its own.
  const dropped = (node, kind, owner) => {
    node = unwrapped(node);
    if (node.kind === SyntaxKind.VoidExpression) return;
    if (node.kind === SyntaxKind.AwaitExpression || node.kind === SyntaxKind.YieldExpression) return;
    if (node.kind === SyntaxKind.ConditionalExpression) {
      dropped(node.whenTrue, kind, owner);
      dropped(node.whenFalse, kind, owner);
      return;
    }
    if (node.kind === SyntaxKind.BinaryExpression) {
      const operator = node.operatorToken.kind;
      if (operator === SyntaxKind.CommaToken) dropped(node.left, "statement");
      if (operator === SyntaxKind.CommaToken || SHORT_CIRCUITS.has(operator)) dropped(node.right, kind, owner);
      return;
    }
    if (!handles(node)) leaves.push({node, kind, owner});
  };

  // A function that is given where `declared()` is the type: what it returns is dropped if that type takes nothing.
  const given = (value, kind, declared) => {
    value = unwrapped(value);
    const owner = {declared};
    if (value.kind !== SyntaxKind.ArrowFunction && value.kind !== SyntaxKind.FunctionExpression) {
      named.push({node: value, kind: `${kind} by its name`, owner});
    } else if (isAsync(value)) {
      if (!catchesItself(value.body)) asyncCallbacks.push({node: value, kind: `async ${kind}`, owner});
    } else if (value.body.kind !== SyntaxKind.Block) {
      dropped(value.body, `returned by a ${kind}`, owner);
    } else {
      const visit = node => {
        if (FUNCTIONS.has(node.kind)) return;
        if (node.kind === SyntaxKind.ReturnStatement && node.expression) {
          dropped(node.expression, `returned by a ${kind}`, owner);
        }
        node.forEachChild(visit);
      };
      value.body.forEachChild(visit);
    }
  };

  const visit = node => {
    if (node.kind === SyntaxKind.ExpressionStatement) dropped(node.expression, "statement");
    else if (node.kind === SyntaxKind.VoidExpression) dropped(node.expression, "void");
    else if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
      const callee = unwrapped(node.expression);
      const method = callee.kind === SyntaxKind.PropertyAccessExpression ? callee.name.text : undefined;
      (node.arguments ?? []).forEach((argument, index) => {
        // finally() waits for what its callback returns, and TypeScript declares that callback as returning nothing.
        if (method === "finally" || NEVER_CALLBACKS.has(argument.kind)) return;
        given(argument, "callback", () => {
          const declared = checker.getContextualTypeForArgumentAtIndex(node, index);
          // An event of the browser takes nothing from its listener, also where the event has no type, as on a port
          // that a closure uses. Where one does wait for a promise, as runtime.onMessage, its type says so.
          const isListener = method === "addListener" && index === 0 && (!declared || isAnything(declared));
          return isListener || (declared && takesNothing(declared));
        });
      });
    }
    if (node.kind === SyntaxKind.BinaryExpression && ASSIGNMENTS.has(node.operatorToken.kind)) {
      const value = unwrapped(node.right);
      if (value.kind === SyntaxKind.ArrowFunction || value.kind === SyntaxKind.FunctionExpression) {
        given(value, "function for a field", () => takesNothing(checker.getTypeAtLocation(node.left)));
      }
    }
    node.forEachChild(visit);
  };
  visit(source);

  // One question for the types of all of them.
  const asked = [...leaves, ...named];
  const types = asked.length ? checker.getTypeAtLocation(asked.map(({node}) => node)) : [];
  const isGivenAway = owner => {
    if (owner && owner.isGivenAway === undefined) owner.isGivenAway = Boolean(owner.declared());
    return !owner || owner.isGivenAway;
  };
  return [
    ...leaves.filter(({owner}, index) => isThenable(types[index]) && isGivenAway(owner)),
    ...named.filter(({owner}, index) => returnsPromise(types[leaves.length + index]) && isGivenAway(owner)),
    ...asyncCallbacks.filter(({owner}) => isGivenAway(owner)),
  ];
}

// The places in the scripts of the given projects: [{config, files}], where `config` is the project's tsconfig.json and
// `tsc` TypeScript's program. Returns [{file, line, column, text, kind}], each place once, also when several projects
// load its script. `text` is the line that the place starts on.
export function floatingPromises(projects, {tsc, cwd}) {
  const api = new API({tsserverPath: tsc, cwd});
  const places = new Map();
  try {
    const snapshot = api.createSnapshot({openProjects: projects.map(({config}) => config)});
    for (const {config, files} of projects) {
      const {checker, program} = snapshot.getConfiguredProject(config);
      const questions = typeQuestions();
      for (const file of files) {
        const source = program.getSourceFile(file);
        const lines = source.text.split("\n");
        const found = placesIn(checker, source, questions).map(({node, kind}) => ({pos: node.getStart(source), kind}));
        for (const {pos, kind} of found.sort((one, other) => one.pos - other.pos)) {
          const {line, character} = source.getLineAndCharacterOfPosition(pos);
          const place = {file, line: line + 1, column: character + 1, text: lines[line].trim(), kind};
          if (!places.has(`${file}:${pos}`)) places.set(`${file}:${pos}`, place);
        }
      }
    }
  } finally {
    api.close();
  }
  return [...places.values()];
}
