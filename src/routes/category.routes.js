import { Router } from 'express';
import { protect } from '../middlewares/auth.middleware.js';
import * as categoryController from '../controllers/category.controller.js';

const router = Router();
router.use(protect);

router.get('/', categoryController.listCategories);
router.get('/starters', categoryController.getStarters);
router.post('/starters/:key', categoryController.addStarter);
router.post('/', categoryController.createCategory);
router.put('/reorder', categoryController.reorderCategories);
router.put('/:id', categoryController.updateCategory);
router.post('/:id/restore', categoryController.restoreCategory);
router.delete('/:id', categoryController.deleteCategory);

router.post('/:categoryId/subcategories', categoryController.createSubcategory);
router.put('/:categoryId/subcategories/reorder', categoryController.reorderSubcategories);
router.put('/subcategories/:id', categoryController.updateSubcategory);
router.post('/subcategories/:id/restore', categoryController.restoreSubcategory);
router.delete('/subcategories/:id', categoryController.deleteSubcategory);

export default router;
