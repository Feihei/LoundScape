import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial } from 'three';
import { extractWorldGeometry } from '../src/scan/geometry.ts';
import { boundsOf } from './scan-helpers.ts';

describe('world geometry extraction', () => {
  it('bakes mesh transforms into world space', () => {
    const mesh = new Mesh(new BoxGeometry(1, 1, 1));
    mesh.scale.set(2, 2, 2);
    mesh.position.set(5, 0, 0);
    const { positions, indices } = extractWorldGeometry(mesh);
    expect(positions.length).toBe(24 * 3);
    expect(indices.length).toBe(36);
    const bounds = boundsOf(positions);
    expect(bounds.minX).toBeCloseTo(4, 6);
    expect(bounds.maxX).toBeCloseTo(6, 6);
    expect(bounds.minY).toBeCloseTo(-1, 6);
    expect(bounds.maxY).toBeCloseTo(1, 6);
    expect(bounds.minZ).toBeCloseTo(-1, 6);
    expect(bounds.maxZ).toBeCloseTo(1, 6);
  });

  it('expands non-indexed geometry with sequential indices', () => {
    const geometry = new BoxGeometry(1, 1, 1).toNonIndexed();
    const { positions, indices } = extractWorldGeometry(new Mesh(geometry));
    expect(positions.length).toBe(36 * 3);
    expect(indices.length).toBe(36);
    for (let i = 0; i < indices.length; i++) {
      expect(indices[i]).toBe(i);
    }
  });

  it('expands instanced meshes', () => {
    const instanced = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial(), 2);
    instanced.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, 0));
    instanced.setMatrixAt(1, new Matrix4().makeTranslation(3, 0, 0));
    const { positions, indices } = extractWorldGeometry(instanced);
    expect(positions.length).toBe(48 * 3);
    expect(indices.length).toBe(72);
    const bounds = boundsOf(positions);
    expect(bounds.minX).toBeCloseTo(-0.5, 6);
    expect(bounds.maxX).toBeCloseTo(3.5, 6);
  });

  it('skips invisible meshes and merges groups', () => {
    const group = new Group();
    const left = new Mesh(new BoxGeometry(1, 1, 1));
    left.position.x = -2;
    const right = new Mesh(new BoxGeometry(1, 1, 1));
    right.position.x = 2;
    const hidden = new Mesh(new BoxGeometry(1, 1, 1));
    hidden.visible = false;
    group.add(left, right, hidden);
    const { positions, indices } = extractWorldGeometry(group);
    expect(positions.length).toBe(48 * 3);
    expect(indices.length).toBe(72);
    const bounds = boundsOf(positions);
    expect(bounds.minX).toBeCloseTo(-2.5, 6);
    expect(bounds.maxX).toBeCloseTo(2.5, 6);
  });

  it('throws when there is nothing to scan', () => {
    expect(() => extractWorldGeometry(new Group())).toThrow(/no visible mesh geometry/);
  });
});