import * as categoryService from '../services/category.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const listCategories = async (req, res, next) => {
  try {
    const { includeArchived, search } = req.query;
    const categories = await categoryService.listCategories(req.user._id, {
      includeArchived: includeArchived === 'true',
      search: typeof search === 'string' ? search : ''
    });
    return apiResponse(res, 200, 'Categories retrieved successfully', { categories });
  } catch (error) {
    next(error);
  }
};

export const getStarters = async (req, res, next) => {
  try {
    return apiResponse(res, 200, 'Suggested starters retrieved', {
      starters: categoryService.SUGGESTED_STARTERS
    });
  } catch (error) {
    next(error);
  }
};

export const addStarter = async (req, res, next) => {
  try {
    const categories = await categoryService.addStarterPack(req.user._id, req.params.key);
    return apiResponse(res, 201, 'Starter category added', { categories });
  } catch (error) {
    next(error);
  }
};

export const createCategory = async (req, res, next) => {
  try {
    const category = await categoryService.createCategory(req.user._id, req.body || {});
    return apiResponse(res, 201, 'Category created successfully', { category });
  } catch (error) {
    next(error);
  }
};

export const updateCategory = async (req, res, next) => {
  try {
    const category = await categoryService.updateCategory(req.user._id, req.params.id, req.body || {});
    return apiResponse(res, 200, 'Category updated successfully', { category });
  } catch (error) {
    next(error);
  }
};

export const restoreCategory = async (req, res, next) => {
  try {
    const category = await categoryService.restoreCategory(req.user._id, req.params.id);
    return apiResponse(res, 200, 'Category restored successfully', { category });
  } catch (error) {
    next(error);
  }
};

export const deleteCategory = async (req, res, next) => {
  try {
    const payload = {
      action: req.body?.action || req.query?.action,
      targetCategoryId: req.body?.targetCategoryId || req.query?.targetCategoryId,
      targetSubcategoryId: req.body?.targetSubcategoryId || req.query?.targetSubcategoryId
    };
    const result = await categoryService.deleteOrArchiveCategory(req.user._id, req.params.id, payload);
    const msg = result.archived
      ? 'Category archived successfully'
      : 'Category deleted successfully';
    return apiResponse(res, 200, msg, result);
  } catch (error) {
    if (error.data) {
      return res.status(error.statusCode || 400).json({
        success: false,
        message: error.message,
        data: error.data
      });
    }
    next(error);
  }
};

export const reorderCategories = async (req, res, next) => {
  try {
    const result = await categoryService.reorderCategories(req.user._id, req.body?.orderedIds);
    return apiResponse(res, 200, 'Categories reordered', result);
  } catch (error) {
    next(error);
  }
};

export const createSubcategory = async (req, res, next) => {
  try {
    const subcategory = await categoryService.createSubcategory(
      req.user._id,
      req.params.categoryId,
      req.body || {}
    );
    return apiResponse(res, 201, 'Subcategory created successfully', { subcategory });
  } catch (error) {
    next(error);
  }
};

export const updateSubcategory = async (req, res, next) => {
  try {
    const subcategory = await categoryService.updateSubcategory(
      req.user._id,
      req.params.id,
      req.body || {}
    );
    return apiResponse(res, 200, 'Subcategory updated successfully', { subcategory });
  } catch (error) {
    next(error);
  }
};

export const restoreSubcategory = async (req, res, next) => {
  try {
    const subcategory = await categoryService.restoreSubcategory(req.user._id, req.params.id);
    return apiResponse(res, 200, 'Subcategory restored successfully', { subcategory });
  } catch (error) {
    next(error);
  }
};

export const deleteSubcategory = async (req, res, next) => {
  try {
    const payload = {
      action: req.body?.action || req.query?.action,
      targetCategoryId: req.body?.targetCategoryId || req.query?.targetCategoryId,
      targetSubcategoryId: req.body?.targetSubcategoryId || req.query?.targetSubcategoryId
    };
    const result = await categoryService.deleteOrArchiveSubcategory(req.user._id, req.params.id, payload);
    const msg = result.archived
      ? 'Subcategory archived successfully'
      : 'Subcategory deleted successfully';
    return apiResponse(res, 200, msg, result);
  } catch (error) {
    if (error.data) {
      return res.status(error.statusCode || 400).json({
        success: false,
        message: error.message,
        data: error.data
      });
    }
    next(error);
  }
};

export const reorderSubcategories = async (req, res, next) => {
  try {
    const result = await categoryService.reorderSubcategories(
      req.user._id,
      req.params.categoryId,
      req.body?.orderedIds
    );
    return apiResponse(res, 200, 'Subcategories reordered', result);
  } catch (error) {
    next(error);
  }
};
