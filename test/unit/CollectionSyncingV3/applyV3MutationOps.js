/*
 * Client-side reconstruction of what collection-service does with the writes `syncV3Collection` computes: the
 * root JSON Patch (`PATCH /v3/collections/{id}`) onto the root, then the item create/update/delete ops
 * (`POST /v3/collections/{id}/mutate`). Ops reference nodes by id (a created node's minted id is immediately
 * addressable by later ops), so the tree is indexed by id as creates land. Like collection-service, it rejects a
 * `replace`/`remove` of a field the node has no value for, a `create` reusing an id, a previous sibling that isn't
 * a child of the parent, and a `delete` of a missing node.
 */
const CHILD_FIELDS = ['items', 'examples'],
  childFieldForKind = (kind) => {
    return kind === 'http-example' ? 'examples' : 'items';
  },
  indexById = (node, map) => {
    if (node && typeof node.id === 'string') {
      map.set(node.id, node);
    }

    CHILD_FIELDS.forEach((field) => {
      (Array.isArray(node[field]) ? node[field] : []).forEach((child) => {
        return indexById(child, map);
      });
    });

    return map;
  },
  pointerKey = (path) => {
    return path.replace(/^\//, '').replace(/~1/g, '/').replace(/~0/g, '~');
  },
  applyJsonPatch = (node, patch) => {
    patch.forEach((patchOp) => {
      const key = pointerKey(patchOp.path);

      if ((patchOp.op === 'replace' || patchOp.op === 'remove') && (node[key] === undefined || node[key] === null)) {
        throw new Error(`${patchOp.op} of ${patchOp.path} must point to an existing value`);
      }

      if (patchOp.op === 'remove') {
        delete node[key];
      }
      else {
        node[key] = patchOp.value;
      }
    });
  },
  removeNode = (root, id) => {
    CHILD_FIELDS.forEach((field) => {
      if (!Array.isArray(root[field])) {
        return;
      }

      root[field] = root[field].filter((child) => {
        return child.id !== id;
      });

      root[field].forEach((child) => {
        removeNode(child, id);
      });
    });
  },
  applyOps = (existing, ops, rootPatch = []) => {
    const root = structuredClone(existing),
      byId = indexById(root, new Map());

    applyJsonPatch(root, rootPatch);

    for (const op of ops) {
      if (op.op === 'update') {
        if (!byId.has(op.id)) {
          throw new Error(`update of missing node ${op.id}`);
        }

        applyJsonPatch(byId.get(op.id), op.patch);
      }
      else if (op.op === 'delete') {
        op.payload.forEach(({ id }) => {
          if (!byId.has(id)) {
            throw new Error(`delete of missing node ${id}`);
          }

          removeNode(root, id);
          byId.delete(id);
        });
      }
      else {
        const parent = byId.get(op.position.parent.id),
          node = Object.assign(structuredClone(op.data), { id: op.id }),
          childField = childFieldForKind(op.data.$kind);

        if (byId.has(op.id)) {
          throw new Error(`create reuses the id ${op.id}`);
        }

        if (!parent) {
          throw new Error(`create under missing parent ${op.position.parent.id}`);
        }

        if (!Array.isArray(parent[childField])) {
          parent[childField] = [];
        }

        const anchorIndex = typeof op.position.previousSibling === 'string' ?
          parent[childField].findIndex((child) => {
            return child.id === op.position.previousSibling;
          }) :
          -1;

        if (typeof op.position.previousSibling === 'string' && anchorIndex === -1) {
          throw new Error(`previousSibling ${op.position.previousSibling} is not a child of ${op.position.parent.id}`);
        }

        parent[childField].splice(anchorIndex + 1, 0, node);
        byId.set(op.id, node);
      }
    }

    return root;
  };

module.exports = { applyOps };
