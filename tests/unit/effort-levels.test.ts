import { describe, it, expect } from 'vitest';
import { effortLevelsForModel, sessionEffortLevels } from '../../src/shared/agent/effort-levels';

const capabilities = {
  effortLevels: ['low', 'medium'],
  effortLevelsByModel: { 'model-a': ['high', 'max'], 'model-empty': [] as string[] },
};

describe('sessionEffortLevels', () => {
  const followsModel = {
    sessionEffortFollowsModel: true,
    effortLevels: ['low', 'medium'],
    effortLevelsByModel: { 'p/a': ['high', 'max'], 'p/b': [] as string[] },
  };

  it('offers the named model\'s own levels when the session follows the model', () => {
    expect(sessionEffortLevels(followsModel, 'p/a')).toEqual(['high', 'max']);
  });

  it('offers none for a model mapped to no levels', () => {
    expect(sessionEffortLevels(followsModel, 'p/b')).toEqual([]);
  });

  it('offers none with no model, even when agent-wide levels exist', () => {
    expect(sessionEffortLevels(followsModel, null)).toEqual([]);
    expect(sessionEffortLevels(followsModel, undefined)).toEqual([]);
    expect(sessionEffortLevels(followsModel, '')).toEqual([]);
  });

  it('offers the agent-wide levels regardless of model when the session does not follow the model', () => {
    const agentWide = { ...followsModel, sessionEffortFollowsModel: false };
    expect(sessionEffortLevels(agentWide, 'p/a')).toEqual(['low', 'medium']);
    expect(sessionEffortLevels(agentWide, null)).toEqual(['low', 'medium']);
    expect(sessionEffortLevels({ effortLevels: ['low'] }, 'p/a')).toEqual(['low']);
  });

  it('offers none for null or undefined capabilities', () => {
    expect(sessionEffortLevels(null, 'p/a')).toEqual([]);
    expect(sessionEffortLevels(undefined, 'p/a')).toEqual([]);
  });
});

describe('effortLevelsForModel', () => {
  it('returns the model\'s own levels when the map lists it', () => {
    expect(effortLevelsForModel(capabilities, 'model-a')).toEqual(['high', 'max']);
  });

  it('falls back to the agent-wide levels for a model the map does not list', () => {
    expect(effortLevelsForModel(capabilities, 'model-b')).toEqual(['low', 'medium']);
  });

  it('returns the agent-wide levels for a null or undefined model', () => {
    expect(effortLevelsForModel(capabilities, null)).toEqual(['low', 'medium']);
    expect(effortLevelsForModel(capabilities, undefined)).toEqual(['low', 'medium']);
  });

  it('returns no levels for null or undefined capabilities', () => {
    expect(effortLevelsForModel(null, 'model-a')).toEqual([]);
    expect(effortLevelsForModel(undefined, 'model-a')).toEqual([]);
  });

  it('returns no levels when capabilities lack effortLevels and the model is unlisted', () => {
    expect(effortLevelsForModel({}, 'model-a')).toEqual([]);
  });

  it('returns an empty list for a model mapped to none, without falling back', () => {
    expect(effortLevelsForModel(capabilities, 'model-empty')).toEqual([]);
  });

  it('ignores inherited Object.prototype members used as a model name', () => {
    for (const model of ['constructor', 'toString', '__proto__']) {
      expect(effortLevelsForModel(capabilities, model)).toEqual(['low', 'medium']);
    }
  });
});
